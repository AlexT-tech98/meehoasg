import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {DatabaseSync} from 'node:sqlite';
import {createOperationRpc} from '../runtime/operations.js';

// Exercise D1's SQLite JSON data contract locally; no Worker or remote binding.
test('local D1 contract: invalidated Full Paid numeric string round-trips on repeated edit',async()=>{
 const sqlite=new DatabaseSync(':memory:');
 try{
  sqlite.exec(readFileSync(new URL('../schema/schema.sql',import.meta.url),'utf8'));
  sqlite.prepare('INSERT INTO app_users(row_key,data) VALUES(?,?)').run('sale1',JSON.stringify({username:'sale1',display_name:'Sale Test',role:'SALE',active:true}));
  const db={
   prepare(sql){const s=sqlite.prepare(sql);return {bind(...args){return {first:async()=>s.get(...args)||null,all:async()=>({results:s.all(...args)}),run:()=>s.run(...args)}}};},
   async batch(statements){sqlite.exec('BEGIN');try{const result=statements.map(s=>s.run());sqlite.exec('COMMIT');return result;}catch(e){sqlite.exec('ROLLBACK');throw e;}}
  };
  const rpc=createOperationRpc(db);let seq=0;
  const mutate=(action,input)=>rpc('mee_ops_mutate',{p_actor:'sale1',p_action:action,p_request_id:'QA-PAY-'+(++seq),p_fingerprint:String(seq).padStart(64,'0'),p_input:input});
  const order={customer:'QA test only',phone:'0000000000',flower:'Test',order_date:'2026-12-31',order_time:'12:00',flower_total:1120000,shipping:'Shop book ship',address:'Test address',payment:'Đã thanh toán toàn bộ đơn',sale:'sale1',card:false,card_qty:0,banner:false,banner_qty:0,charm_fee:0,paper_fee:0,vat:0,ship_fee:64000,ship_confirmed:true,image_urls:['r2://order-images/qa.jpg']};
  const a=await mutate('createOrder',{newOrderId:'QA-PAY-ROUNDTRIP',order,fullPaidRequested:true,newBillUrls:['r2://settlement-bills/qa.jpg']});assert.equal(a.ok,true);assert.equal(a.row.full_paid_total,1184000);
  // Mimic old imported PostgreSQL numeric string.
  const seeded={...a.row,full_paid_total:'1184000.00'};sqlite.prepare('UPDATE orders SET data=? WHERE row_key=?').run(JSON.stringify(seeded),a.orderId);
  const change={...order,card:true,card_qty:2,card_text:'Test card'};
  const b=await mutate('updateOrder',{orderId:a.orderId,expectedUpdatedAt:a.row.updated_at,order:change,fullPaidRequested:true});
  assert.equal(b.ok,true);assert.equal(b.row.full_paid,false);assert.equal(b.row.payment,'Đã thanh toán 1184000 đ');
  const ui=readFileSync(new URL('../public/html',import.meta.url),'utf8');const c={Intl};vm.createContext(c);vm.runInContext(ui.slice(ui.indexOf('function paymentMoneyValue('),ui.indexOf('function paymentFields(')),c);
  for(const label of [b.row.payment,'Đã thanh toán 1184000.00 đ']){
   const n=c.paymentMoneyValue(c.paymentAmountInput(label));assert.equal(n,1184000);
   const row=JSON.parse(sqlite.prepare('SELECT data FROM orders WHERE row_key=?').get(a.orderId).data);
   const r=await mutate('updateOrder',{orderId:a.orderId,expectedUpdatedAt:row.updated_at,order:{...change,payment:'Đã cọc '+new Intl.NumberFormat('vi-VN').format(n)+' đ'},fullPaidRequested:false});
   assert.equal(r.ok,true);assert.equal(r.row.payment,'Đã cọc 1.184.000 đ');assert.equal(r.row.full_paid,false);
  }
 }finally{sqlite.close()}
});
