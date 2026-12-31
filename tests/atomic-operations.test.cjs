const {test,before,after,beforeEach}=require('node:test');
const assert=require('node:assert/strict'),fs=require('node:fs'),crypto=require('node:crypto');
const {PGlite}=require('@electric-sql/pglite');
let db,api,seq=0;
const user={username:'sale1',display_name:'Sale 1',role:'SALE'},admin={username:'admin',display_name:'Admin',role:'ADMIN'};
const base=()=>({customer:'Khách test',phone:'0900000000',date:'2026-10-08',time:'10:00',flower:'Tulip',flowerTotal:500000,shipping:'Ghé lấy',payment:'Chưa thanh toán',card:false,banner:false,shipFeeActive:'0'});
const hash=x=>crypto.createHash('sha256').update(x).digest('hex');
async function rpc(action,input,{actor='sale1',key='req-'+(++seq),fingerprint=hash(key)}={}){
 return (await db.query('select public.mee_ops_mutate($1,$2,$3,$4,$5::jsonb) as result',[actor,key,action,fingerprint,JSON.stringify(input)])).rows[0].result;
}
async function create(overrides={},options={}){
 const order=api.normalizeOperationOrder({...base(),...overrides},user);
 return rpc('createOrder',{newOrderId:'ORDER-'+(++seq),order,fullPaidRequested:false,newImageUrls:[],newBillUrls:[],...options.input},options);
}
async function current(id){return (await db.query('select to_jsonb(o) as row from public.orders o where id=$1',[id])).rows[0]?.row}
async function edit(row,overrides={},extras={},opts={}){
 const d={...base(),customer:row.customer,flower:row.flower,note:row.note,flowerTotal:row.flower_total,shipping:row.shipping,shipFeeActive:row.ship_confirmed?'1':'0',shipFee:row.ship_fee,...overrides};
 const order=api.normalizeOperationOrder(d,user,row);order.image_urls=row.image_urls;
 return rpc('updateOrder',{orderId:row.id,expectedUpdatedAt:row.updated_at,order,fullPaidRequested:row.full_paid,newBillUrls:[],newImageUrls:[],...extras},opts);
}
before(async()=>{
 api=await import('../supabase/functions/_shared/operations.js');if(process.env.AUDIT_DATABASE_URL){const {Pool}=require('pg');const pool=new Pool({connectionString:process.env.AUDIT_DATABASE_URL,max:4});db={query:(...args)=>pool.query(...args),exec:sql=>pool.query(sql),close:()=>pool.end()};}else db=new PGlite();
 await db.exec('create role anon;create role authenticated;create role service_role;create schema storage;create table storage.buckets(id text primary key,name text,public boolean,file_size_limit integer,allowed_mime_types text[]);');
 await db.exec(fs.readFileSync('supabase/schema.sql','utf8'));
 for(const f of fs.readdirSync('supabase/migrations').sort())await db.exec(fs.readFileSync('supabase/migrations/'+f,'utf8'));
 await db.exec("insert into app_users(username,password_hash,display_name,role) values ('admin','test','Admin','ADMIN'),('sale1','test','Sale 1','SALE'),('sale2','test','Sale 2','SALE'),('tho','test','Thợ','THO_OPS');");
});
after(async()=>{await db.close()});
beforeEach(async()=>{await db.exec('truncate operation_receipts,settlement_requests,orders,activity_log restart identity cascade;')});
test('normal order is committed with accessories, shipping author and audit together',async()=>{
 const r=await create({card:true,cardQty:2,cardText:'Chúc mừng',shipping:'Shop book ship',shipFeeActive:'1',shipFee:45000});
 assert.equal(r.ok,true);assert.equal(r.row.card_qty,2);assert.equal(Number(r.row.ship_fee),45000);assert.equal(r.row.ship_fee_updated_by,'sale1');
 assert.equal((await db.query('select count(*)::int as n from activity_log')).rows[0].n,1);
});
test('two different bouquets with the old duplicate signature remain two orders',async()=>{
 const a=await create({flower:'Tulip'}),b=await create({flower:'Hồng Ecuador'});assert.equal(a.ok,true);assert.equal(b.ok,true);assert.notEqual(a.orderId,b.orderId);
 assert.equal((await db.query('select count(*)::int as n from orders')).rows[0].n,2);
});
test('lost-response retry returns one receipt without mutating the order',async()=>{
 const key='same-create',a=await create({}, {key}),b=await create({}, {key});assert.equal(b.ok,true);assert.equal(b.idempotent,true);assert.equal(a.orderId,b.orderId);
 assert.equal((await db.query('select count(*)::int as n from orders')).rows[0].n,1);
});
test('changed content with a committed key is rejected',async()=>{
 await create({}, {key:'same',fingerprint:hash('a')});const r=await create({flower:'Other'},{key:'same',fingerprint:hash('b')});assert.equal(r.code,'REQUEST_CHANGED');
});
test('another actor cannot reuse request ID to modify an existing order',async()=>{
 const a=await create({}, {key:'shared-key'});const r=await create({card:true,cardQty:9,cardText:'Other'},{key:'shared-key',actor:'sale2'});assert.equal(r.code,'LEGACY_REQUEST_EXISTS');assert.equal((await current(a.orderId)).card_qty,0);
});
test('owner and optimistic timestamp are checked inside the transaction',async()=>{
 const a=await create();const blocked=await edit(a.row,{note:'wrong'},{},{actor:'sale2'});assert.equal(blocked.code,'NOT_OWNER');
 const b=await edit(a.row,{note:'A new'});assert.equal(b.ok,true);const c=await edit(a.row,{flower:'B new'});assert.equal(c.code,'ORDER_CONFLICT');assert.equal((await current(a.orderId)).note,'A new');
});
test('database refuses invalid time, shipping and negative money',async()=>{
 for(const patch of [{order_time:'99:99'},{shipping:'INVALID'},{charm_fee:-1},{vat:-1},{flower_total:-1}]){
 const order={...api.normalizeOperationOrder(base(),user),...patch};const r=await rpc('createOrder',{newOrderId:'bad-'+(++seq),order,newBillUrls:[]});assert.equal(r.code,'ORDER_INPUT_INVALID');}
 assert.equal((await db.query('select count(*)::int as n from orders')).rows[0].n,0);
});
test('edge validator rejects malformed money, dates and out-of-range card counts',()=>{
 for(const patch of [{flowerTotal:'abc'},{time:'99:99'},{date:'2026-02-30'},{charmFee:-1},{card:true,cardQty:100,cardText:'Hello'}])assert.throws(()=>api.normalizeOperationOrder({...base(),...patch},user));
 assert.equal(api.operationMoney('1.500.000'),1500000);assert.equal(api.operationMoney('1.500.000,50'),1500000.5);
});
test('Full Paid commits evidence and the exact 645000 total with ship and 2 cards',async()=>{
 const r=await create({card:true,cardQty:2,cardText:'Hi',banner:true,bannerText:'Hi',charmFee:15000,paperFee:20000,vat:10000,shipping:'Shop book ship',shipFeeActive:'1',shipFee:45000},{input:{fullPaidRequested:true,newBillUrls:['supabase://settlement-bills/bill.jpg'],order:{...api.normalizeOperationOrder({...base(),card:true,cardQty:2,cardText:'Hi',banner:true,bannerText:'Hi',charmFee:15000,paperFee:20000,vat:10000,shipping:'Shop book ship',shipFeeActive:'1',shipFee:45000},user),image_urls:['supabase://order-images/sample.jpg']}}});
 assert.equal(r.ok,true);assert.equal(r.row.full_paid,true);assert.equal(Number(r.row.full_paid_total),645000);assert.equal(r.row.full_paid_bill_urls.length,1);
});
test('Full Paid missing evidence leaves no partial order',async()=>{
 const r=await create({}, {input:{fullPaidRequested:true}});assert.equal(r.code,'FULL_PAID_EVIDENCE_REQUIRED');assert.equal((await db.query('select count(*)::int as n from orders')).rows[0].n,0);
});
test('increase invalidates Full Paid, preserves collected amount, new bill can reconfirm',async()=>{
 const order=api.normalizeOperationOrder(base(),user);order.image_urls=['supabase://order-images/sample.jpg'];const a=await create({}, {input:{order,fullPaidRequested:true,newBillUrls:['supabase://settlement-bills/bill.jpg']}});
 const b=await edit(a.row,{flowerTotal:600000});assert.equal(b.ok,true);assert.equal(b.row.full_paid,false);assert.match(b.row.payment,/500000/);
 const c=await edit(b.row,{}, {fullPaidRequested:true,newBillUrls:['supabase://settlement-bills/new.jpg']});assert.equal(c.row.full_paid,true);assert.equal(Number(c.row.full_paid_total),600000);
});
test('Full Paid invalidation + repeated edit preserves exact paid VND and 20000 card debt',async()=>{
 const attrs={flowerTotal:1120000,shipping:'Shop book ship',shipFeeActive:'1',shipFee:64000,address:'Test address'};
 const order=api.normalizeOperationOrder({...base(),...attrs},user);order.image_urls=['supabase://order-images/sample.jpg'];
 const a=await create({}, {input:{order,fullPaidRequested:true,newBillUrls:['supabase://settlement-bills/bill.jpg']}});
 assert.equal(a.ok,true);assert.equal(Number(a.row.full_paid_total),1184000);
 const card={...attrs,card:true,cardQty:2,cardText:'Test card',payment:'Đã thanh toán toàn bộ đơn'};
 const b=await edit(a.row,card);assert.equal(b.ok,true);assert.equal(b.row.full_paid,false);assert.equal(b.row.payment,'Đã thanh toán 1184000 đ');
 const ui=fs.readFileSync('html','utf8');const vm=require('node:vm');const c={Intl};
 vm.createContext(c);vm.runInContext(ui.slice(ui.indexOf('function paymentMoneyValue('),ui.indexOf('function paymentFields(')),c);
 for(const label of [b.row.payment,'Đã thanh toán 1184000.00 đ']){
  const dep=c.paymentMoneyValue(c.paymentAmountInput(label));assert.equal(dep,1184000);
  const row=await current(a.orderId);
  const d=await edit(row,{...card,payment:'Đã cọc '+new Intl.NumberFormat('vi-VN').format(dep)+' đ'});
  assert.equal(d.ok,true);assert.equal(d.row.full_paid,false);assert.equal(d.row.payment,'Đã cọc 1.184.000 đ');
  const money=(await db.query('select public.mee_ops_paid(o) as paid,public.mee_ops_debt(o) as debt from public.orders o where id=$1',[a.orderId])).rows[0];
  assert.equal(Number(money.paid),1184000);assert.equal(Number(money.debt),20000);
 }
});
test('invalid retained image cannot be attached to another order',async()=>{
 const a=await create();const r=await edit(a.row,{}, {order:{...api.normalizeOperationOrder(base(),user),image_urls:['supabase://order-images/foreign.jpg']}});assert.equal(r.code,'IMAGE_INVALID');
});
test('failure in final audit rolls back order, Full Paid and receipt',async()=>{
 await db.exec("create function test_fail_audit() returns trigger language plpgsql as $$ begin raise exception 'TEST_AUDIT_FAILURE'; end $$; create trigger test_fail before insert on activity_log for each row execute function test_fail_audit();");
 try{await assert.rejects(()=>create(),/TEST_AUDIT_FAILURE/);assert.equal((await db.query('select count(*)::int as n from orders')).rows[0].n,0);assert.equal((await db.query('select count(*)::int as n from operation_receipts')).rows[0].n,0);}
 finally{await db.exec('drop trigger test_fail on activity_log;drop function test_fail_audit();')}
});
async function delivered(){const a=await create({shipping:'Shop book ship',shipFeeActive:'1',shipFee:45000});await db.query("update orders set status='Đã giao' where id=$1",[a.orderId]);return current(a.orderId)}
async function submit(row,key){return rpc('submitSettlement',{orderId:row.id,expectedUpdatedAt:row.updated_at,newSettlementId:'SET-'+(++seq),newBillUrls:['supabase://settlement-bills/bill.jpg']},{key:key||'submit-'+(++seq)})}
test('submission uses canonical ship total and cannot have a second pending request',async()=>{
 const row=await delivered(),a=await submit(row,'submit-key'),retry=await submit(row,'submit-key');assert.equal(a.ok,true);assert.equal(Number(a.requiredAmount),545000);assert.equal(retry.idempotent,true);
 const b=await submit(await current(row.id));assert.equal(b.code,'SETTLEMENT_EXISTS');assert.equal((await db.query('select count(*)::int as n from settlement_requests')).rows[0].n,1);
});
test('sale cannot change another sale shipping on any RPC path',async()=>{
 const row=await delivered();const r=await rpc('saveShipFee',{orderId:row.id,expectedUpdatedAt:row.updated_at,shipFee:1},{actor:'sale2'});assert.equal(r.code,'NOT_OWNER');assert.equal(Number((await current(row.id)).ship_fee),45000);
});
test('review commits APPROVED, settled, audit and receipt atomically and retries safely',async()=>{
 const row=await delivered(),a=await submit(row);const r=await rpc('reviewSettlement',{settlementId:a.requestId,decision:'APPROVED'},{actor:'admin',key:'review-key'});assert.equal(r.ok,true);assert.equal(r.row.settled,true);
 const retry=await rpc('reviewSettlement',{settlementId:a.requestId,decision:'APPROVED'},{actor:'admin',key:'review-key'});assert.equal(retry.idempotent,true);
 assert.equal((await db.query('select status from settlement_requests')).rows[0].status,'APPROVED');
});
test('failure after request approval rolls back BOTH finance tables',async()=>{
 const row=await delivered(),a=await submit(row);
 await db.exec("create function test_fail_settled() returns trigger language plpgsql as $$ begin if new.settled then raise exception 'TEST_SETTLED_FAILURE'; end if;return new;end $$;create trigger test_fail before update on orders for each row execute function test_fail_settled();");
 try{await assert.rejects(()=>rpc('reviewSettlement',{settlementId:a.requestId,decision:'APPROVED'},{actor:'admin'}),/TEST_SETTLED_FAILURE/);assert.equal((await db.query('select status from settlement_requests')).rows[0].status,'PENDING');assert.equal((await current(row.id)).settled,false);}
 finally{await db.exec('drop trigger test_fail on orders;drop function test_fail_settled();')}
});
test('already APPROVED historical inconsistency is repaired only by admin approval',async()=>{
 const row=await delivered(),a=await submit(row);await db.query("update settlement_requests set status='APPROVED' where id=$1",[a.requestId]);const r=await rpc('reviewSettlement',{settlementId:a.requestId,decision:'APPROVED'},{actor:'admin'});assert.equal(r.row.settled,true);
});
test('rejection unlocks the order but opposite repeated review cannot change outcome',async()=>{
 const row=await delivered(),a=await submit(row);const r=await rpc('reviewSettlement',{settlementId:a.requestId,decision:'REJECTED',reason:'Bill sai'},{actor:'admin'});assert.equal(r.ok,true);assert.equal(r.row.settled,false);
 const conflict=await rpc('reviewSettlement',{settlementId:a.requestId,decision:'APPROVED'},{actor:'admin'});assert.equal(conflict.code,'REVIEW_CONFLICT');assert.equal((await edit(await current(row.id),{note:'Corrected'})).ok,true);
});
test('locked orders cannot be edited or have fees changed',async()=>{
 const row=await delivered();await submit(row);const n=await current(row.id);assert.equal((await edit(n,{note:'wrong'})).code,'ORDER_LOCKED');assert.equal((await rpc('saveShipFee',{orderId:n.id,expectedUpdatedAt:n.updated_at,shipFee:1})).code,'ORDER_LOCKED');
});
test('RPC execution is unavailable to anon/authenticated roles',async()=>{
 await db.exec('set role anon;');try{await assert.rejects(()=>db.query("select public.mee_ops_mutate('sale1','x','createOrder',$1,'{}')",[hash('x')]),/permission denied/);}finally{await db.exec('reset role;')}
});
test('receipt is returned before uploads after an ambiguous edge response',async()=>{
 let uploads=0,mutationCalls=0,receipt=null;
 const service=api.createOperationService({db:async(name,q,m,body)=>{if(name==='rpc/mee_ops_lookup')return receipt;mutationCalls++;receipt={ok:true,orderId:'ONE'};throw Error('Lost response after commit');},one:async()=>null,sha256:async s=>hash(s),newId:()=> 'ONE',uploadImages:async()=>{uploads++;return ['supabase://order-images/a.jpg']}});
 const payload={requestId:'same',order:{...base(),imageFiles:[{data:'test'}]}};await assert.rejects(()=>service.run('createOrder',payload,user),/Lost response/);const r=await service.run('createOrder',payload,user);assert.equal(r.orderId,'ONE');assert.equal(uploads,2);assert.equal(mutationCalls,1);
});

test('missing DB fields cannot bypass boundary validation through SQL NULL semantics',async()=>{
 for(const field of ['order_time','shipping','card','banner','ship_confirmed']){const order={...api.normalizeOperationOrder(base(),user),[field]:null};const r=await rpc('createOrder',{newOrderId:'bad-'+(++seq),order,newBillUrls:[]});assert.equal(r.code,'ORDER_INPUT_INVALID');}
 const order={...api.normalizeOperationOrder({...base(),card:true,cardQty:1,cardText:'Hi'},user),card_qty:null};assert.equal((await rpc('createOrder',{newOrderId:'bad-'+(++seq),order,newBillUrls:[]})).code,'ORDER_INPUT_INVALID');
});

// These tests require independent PostgreSQL connections; PGlite has one session.
test('two real PostgreSQL sessions retry the same creation with exactly one order and audit',{skip:!process.env.AUDIT_DATABASE_URL},async()=>{
 const [a,b]=await Promise.all([create({}, {key:'concurrent-key'}),create({}, {key:'concurrent-key'})]);
 assert.equal(a.ok,true);assert.equal(b.ok,true);assert.equal(a.orderId,b.orderId);assert.equal(a.idempotent===true||b.idempotent===true,true);
 assert.equal((await db.query('select count(*)::int as n from orders')).rows[0].n,1);assert.equal((await db.query('select count(*)::int as n from activity_log')).rows[0].n,1);
});
test('two real PostgreSQL sessions edit a stale snapshot with exactly one winner',{skip:!process.env.AUDIT_DATABASE_URL},async()=>{
 const a=await create(),results=await Promise.all([edit(a.row,{note:'Session A'}),edit(a.row,{flower:'Session B'})]);
 assert.equal(results.filter(r=>r.ok).length,1);assert.equal(results.filter(r=>r.code==='ORDER_CONFLICT').length,1);
 const row=await current(a.orderId);assert.equal(row.note==='Session A'||row.flower==='Session B',true);
 assert.equal(row.note==='Session A'&&row.flower==='Session B',false);
});
test('two real PostgreSQL sessions submit settlement with exactly one pending request',{skip:!process.env.AUDIT_DATABASE_URL},async()=>{
 const row=await delivered(),results=await Promise.all([submit(row),submit(row)]);
 assert.equal(results.filter(r=>r.ok).length,1);assert.equal(results.filter(r=>r.code==='ORDER_CONFLICT').length,1);
 assert.equal((await db.query('select count(*)::int as n from settlement_requests')).rows[0].n,1);
});
test('two real PostgreSQL sessions concurrently delete the same order with exactly one winner and one history row',{skip:!process.env.AUDIT_DATABASE_URL},async()=>{
 const a=await create({payment:'Đã cọc 250000 đ'});
 const results=await Promise.all([
  rpc('deleteOrder',{orderId:a.orderId,expectedUpdatedAt:a.row.updated_at,reason:'Khách hủy',reasonCode:'CUSTOMER_CANCELLED'},{actor:'sale1'}),
  rpc('deleteOrder',{orderId:a.orderId,expectedUpdatedAt:a.row.updated_at,reason:'Admin hủy',reasonCode:'CUSTOMER_CANCELLED'},{actor:'admin'})
 ]);
 assert.equal(results.filter(r=>r.ok).length,1);
 assert.equal(results.filter(r=>!r.ok&&['ALREADY_DELETED','ORDER_CONFLICT'].includes(r.code)).length,1);
 assert.equal((await current(a.orderId)).is_deleted,true);
 assert.equal((await db.query("select count(*)::int as n from order_deletion_history where order_id=$1 and event_type='DELETE'",[a.orderId])).rows[0].n,1);
});
test('two real PostgreSQL sessions serialize deleteOrder vs reviewSettlement without inconsistent state',{skip:!process.env.AUDIT_DATABASE_URL},async()=>{
 const row=await delivered(),sub=await submit(row),fresh=await current(row.id);
 const [delRes,revRes]=await Promise.all([
  rpc('deleteOrder',{orderId:row.id,expectedUpdatedAt:fresh.updated_at,reason:'Hủy khi đang chờ duyệt',reasonCode:'CUSTOMER_CANCELLED'},{actor:'sale1'}),
  rpc('reviewSettlement',{settlementId:sub.requestId,decision:'APPROVED'},{actor:'admin'})
 ]);
 const finalRow=await current(row.id);
 const reqStatus=(await db.query('select status from settlement_requests where id=$1',[sub.requestId])).rows[0].status;
 if(delRes.ok){
  assert.equal(revRes.ok,false);assert.equal(revRes.code,'ORDER_DELETED');
  assert.equal(finalRow.is_deleted,true);assert.equal(finalRow.settled,false);assert.equal(reqStatus,'PENDING');
 }else{
  assert.equal(revRes.ok,true);assert.equal(delRes.code,'ORDER_CONFLICT');
  assert.equal(finalRow.is_deleted,false);assert.equal(finalRow.settled,true);assert.equal(reqStatus,'APPROVED');
 }
});
test('two real PostgreSQL sessions concurrently restore the same trashed order with exactly one winner and one history row',{skip:!process.env.AUDIT_DATABASE_URL},async()=>{
 const a=await create({payment:'Đã cọc 250000 đ'});
 const del=await rpc('deleteOrder',{orderId:a.orderId,expectedUpdatedAt:a.row.updated_at,reason:'Hủy tạm',reasonCode:'CUSTOMER_CANCELLED'},{actor:'admin'});
 assert.equal(del.ok,true);
 const results=await Promise.all([
  rpc('restoreOrder',{orderId:a.orderId,expectedUpdatedAt:del.row.updated_at,reason:'Khôi phục A'},{actor:'admin'}),
  rpc('restoreOrder',{orderId:a.orderId,expectedUpdatedAt:del.row.updated_at,reason:'Khôi phục B'},{actor:'admin'})
 ]);
 assert.equal(results.filter(r=>r.ok).length,1);
 assert.equal(results.filter(r=>!r.ok&&['NOT_DELETED','ORDER_CONFLICT'].includes(r.code)).length,1);
 assert.equal((await current(a.orderId)).is_deleted,false);
 assert.equal((await db.query("select count(*)::int as n from order_deletion_history where order_id=$1 and event_type='RESTORE'",[a.orderId])).rows[0].n,1);
});

test('banner quantity is persisted and charged at 35k per banner',async()=>{
 const a=await create({banner:true,bannerQty:3,bannerText:'Banner test'});
 assert.equal(a.ok,true);assert.equal(a.row.banner_qty,3);
 const r=await db.query('select public.mee_ops_total(o) as total from public.orders o where id=$1',[a.orderId]);
 assert.equal(Number(r.rows[0].total),605000);
});
test('banner quantity validation rejects zero and non-integer counts',()=>{
 assert.throws(()=>api.normalizeOperationOrder({...base(),banner:true,bannerText:'Test',bannerQty:0},user));
 assert.throws(()=>api.normalizeOperationOrder({...base(),banner:true,bannerText:'Test',bannerQty:1.5},user));
});

test('THO_OPS owner can submit own eligible settlement and cannot approve it',async()=>{
 let row=await delivered();await db.query("update orders set sale='Thợ' where id=$1",[row.id]);row=await current(row.id);
 const submitted=await rpc('submitSettlement',{orderId:row.id,expectedUpdatedAt:row.updated_at,newSettlementId:'THO-'+(++seq),newBillUrls:['supabase://settlement-bills/tho.jpg']},{actor:'tho'});
 assert.equal(submitted.ok,true,JSON.stringify(submitted));
 const denied=await rpc('reviewSettlement',{settlementId:submitted.requestId,decision:'APPROVED'},{actor:'tho'});
 assert.equal(denied.code,'NOT_OWNER');
 const approved=await rpc('reviewSettlement',{settlementId:submitted.requestId,decision:'APPROVED'},{actor:'admin'});
 assert.equal(approved.ok,true,JSON.stringify(approved));
});

test('SALE cannot submit another owner order and denial writes nothing',async()=>{
 const row=await delivered();
 for(const actor of ['sale2','tho']){const submitResult=await rpc('submitSettlement',{orderId:row.id,expectedUpdatedAt:row.updated_at,newSettlementId:'CROSS-'+(++seq),newBillUrls:['supabase://settlement-bills/cross-sale.jpg']},{actor});assert.equal(submitResult.code,'NOT_OWNER');}assert.deepEqual(await current(row.id),row);assert.equal((await db.query('select count(*)::int as n from settlement_requests')).rows[0].n,0);
});

test('ADMIN cannot submit another owner order; only owner submits, ADMIN reviews',async()=>{const row=await delivered();const denied=await rpc('submitSettlement',{orderId:row.id,expectedUpdatedAt:row.updated_at,newSettlementId:'BAD-ADMIN',newBillUrls:['supabase://settlement-bills/bill.jpg']},{actor:'admin'});assert.equal(denied.code,'NOT_OWNER');const own=await submit(row);assert.equal(own.ok,true);const approved=await rpc('reviewSettlement',{settlementId:own.requestId,decision:'APPROVED'},{actor:'admin'});assert.equal(approved.ok,true);});

test('zero outstanding balance still permits owner settlement with a bill and Admin approval',async()=>{const a=await create({payment:'Đã thanh toán 500000 đ'});await db.query("update orders set status='Đã giao' where id=$1",[a.orderId]);const row=await current(a.orderId);assert.equal(row.full_paid,false);assert.equal(row.settled,false);const submitted=await submit(row);assert.equal(submitted.ok,true,JSON.stringify(submitted));const approved=await rpc('reviewSettlement',{settlementId:submitted.requestId,decision:'APPROVED'},{actor:'admin'});assert.equal(approved.ok,true);assert.equal((await current(row.id)).settled,true);});

test('concurrent duplicate normalized username creation is blocked at DB level without overwriting existing account',async()=>{
 const variants=['race_user','RACE_USER',' race_user ','Ráce_User'];
 const results=await Promise.allSettled(variants.map((u,idx)=>db.query(
   'insert into public.app_users(username,password_hash,display_name,role,active) values ($1,$2,$3,$4,true)',
   [u,'hash-'+idx,'User '+idx,'SALE']
 )));
 const okCount=results.filter(r=>r.status==='fulfilled').length;
 const dupCount=results.filter(r=>r.status==='rejected'&&String(r.reason?.code||r.reason?.message||'').match(/23505|unique/i)).length;
 assert.equal(okCount,1,'Exactly one concurrent insert may succeed');
 assert.equal(dupCount,variants.length-1,'All concurrent normalized duplicates must fail with 23505');
 const saved=await db.query("select username,password_hash,display_name from public.app_users where public.mee_username_norm(username)='race_user'");
 assert.equal(saved.rows.length,1);
 await db.query("delete from public.app_users where public.mee_username_norm(username)='race_user'");
});
