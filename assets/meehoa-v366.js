/* Canonical latest ops runtime: order ergonomics, copy and delete flow. Dashboard hourly tracking is owned by v361. */
(function(){
  'use strict';
  var DELETE_URL='https://zxnfhshnavbmvdthrmrd.supabase.co/functions/v1/meehoasg-delete-order';

  function qs(s,r){return (r||document).querySelector(s)}
  function qsa(s,r){return Array.from((r||document).querySelectorAll(s))}
  function money(v){var d=String(v==null?'':v).replace(/\D/g,'');return d?new Intl.NumberFormat('vi-VN').format(Number(d)):''}
  function vnd(v){return new Intl.NumberFormat('vi-VN').format(Number(v||0))+'đ'}
  function dateVN(v){var s=String(v||'');var m=s.match(/^(\d{4})-(\d{2})-(\d{2})$/);return m?m[3]+'/'+m[2]+'/'+m[1]:s}
  function parseId(form){var s=form&&form.getAttribute('onsubmit')||'';var m=s.match(/saveOrder\(event,'([^']*)'/);return m?m[1]:''}

  function findOrderDeep(id){
    if(!id||!window.S)return null;
    if(S.orders&&typeof S.orders.get==='function'){var remembered=S.orders.get(id);if(remembered)return remembered}
    var seen=new Set();
    function walk(v){
      if(!v||typeof v!=='object'||seen.has(v))return null;
      seen.add(v);
      if(v.id===id)return v;
      if(v instanceof Map){
        var direct=v.get(id);if(direct)return direct;
        for(var mv of v.values()){var mr=walk(mv);if(mr)return mr}
        return null;
      }
      if(Array.isArray(v)){
        for(var i=0;i<v.length;i++){var r=walk(v[i]);if(r)return r}
      }else{
        for(var k in v){if(k==='user'||k==='options')continue;var r2=walk(v[k]);if(r2)return r2}
      }
      return null;
    }
    return walk(S.data)||walk(S.cache)||walk(S.orders)||null;
  }

  function replaceTextInput(input){
    if(!input||input.tagName!=='INPUT')return input;
    var t=(input.type||'text').toLowerCase();
    if(!['text','tel'].includes(t))return input;
    var ta=document.createElement('textarea');
    Array.from(input.attributes).forEach(function(a){if(!['type','value'].includes(a.name))ta.setAttribute(a.name,a.value)});
    ta.value=input.value||'';ta.dataset.meeMultiline='1';ta.rows=1;input.replaceWith(ta);return ta;
  }
  function patchMultiline(form){
    qsa('[maxlength]',form).forEach(function(x){x.removeAttribute('maxlength')});
    ['customer','phone','address','cardText','bannerText','charmText','paperText'].forEach(function(name){var x=qs('[name="'+name+'"]',form);if(x&&x.tagName==='INPUT')replaceTextInput(x)});
    qsa('textarea',form).forEach(function(x){x.removeAttribute('maxlength');x.style.maxHeight='none'});
    if(window.MEE_AUTOGROW&&window.MEE_AUTOGROW.bind)window.MEE_AUTOGROW.bind(form);
  }
  function patchMoney(form){
    ['flowerTotal','depositAmount','charmFee','paperFee','vat','shipFee'].forEach(function(name){
      var x=qs('[name="'+name+'"]',form);if(!x)return;
      x.type='text';x.inputMode='numeric';x.classList.add('mee-money-v365');x.removeAttribute('step');x.removeAttribute('min');
      if(x.value)x.value=money(x.value);
      if(!x.dataset.meeMoney365){x.dataset.meeMoney365='1';x.addEventListener('input',function(){if(window.MEEOPS7&&MEEOPS7.formatMoneyInput)MEEOPS7.formatMoneyInput(x);else x.value=money(x.value)})}
    })
  }
  function patchOrderForm(){var form=qs('#orderForm');if(!form)return;patchMultiline(form);patchMoney(form)}

  function buildCopyText(o){
    if(!o)return'';
    var q=Math.max(1,Number(o.cardQty||1)),accessory=[];
    if(o.card)accessory.push('Thiệp: '+(o.cardText||'')+' ('+vnd(q*10000)+')');
    if(o.banner){var bq=Math.max(1,Number(o.bannerQty||1));accessory.push('Banner ×'+bq+': '+(o.bannerText||'')+' ('+vnd(bq*35000)+')');}
    if(Number(o.charmFee))accessory.push('Charm: '+(o.charmText||'')+' ('+vnd(o.charmFee)+')');
    if(Number(o.paperFee))accessory.push('Thay giấy: '+(o.paperText||'')+' ('+vnd(o.paperFee)+')');
    var out=[
      'THÔNG TIN ĐƠN HÀNG',
      'Khách hàng: '+(o.customer||''),
      'SĐT: '+(o.phone||''),
      'Nhận: '+dateVN(o.date)+(o.time?' · '+o.time:''),
      '',
      'MẪU HOA',
      o.flower||''
    ];
    if(String(o.note||'').trim())out.push('Note: '+o.note);
    if(String(o.tagNoteFree||'').trim())out.push('Tag note free: '+o.tagNoteFree);
    if(accessory.length)out=out.concat(['','PHỤ KIỆN']).concat(accessory);
    out=out.concat([
      '',
      'GIAO NHẬN',
      o.shipping||'',
      o.address?'Địa chỉ: '+o.address:'',
      '',
      'THANH TOÁN',
      'Tiền hoa: '+vnd(o.flowerTotal!==undefined?o.flowerTotal:o.total),
      'Thanh toán: '+(o.payment||'')
    ]);
    return out.filter(function(x,i,a){return x!==''||a[i-1]!==''}).join('\n').trim();
  }

  function textareaCopy(value){
    var ta=document.createElement('textarea');
    ta.value=value;ta.setAttribute('readonly','');
    ta.style.position='fixed';ta.style.left='0';ta.style.top='0';ta.style.width='2px';ta.style.height='2px';ta.style.opacity='0.01';ta.style.fontSize='16px';ta.style.zIndex='2147483647';
    document.body.appendChild(ta);ta.focus();ta.select();
    try{ta.setSelectionRange(0,value.length)}catch(_){ }
    var ok=false;try{ok=!!document.execCommand&&document.execCommand('copy')}catch(_){ok=false}
    ta.remove();return ok;
  }
  function copyNow(value,label){
    value=String(value||'');
    if(!value){if(window.toast)window.toast('Không có '+label+' để sao chép.',1);return Promise.resolve(false)}
    function success(){if(window.toast)window.toast('Đã sao chép '+label);return true}
    function manual(){try{window.prompt('Sao chép thủ công nội dung bên dưới:',value)}catch(_){ }return false}
    if(textareaCopy(value))return Promise.resolve(success());
    if(navigator.clipboard&&typeof navigator.clipboard.writeText==='function'){
      try{return navigator.clipboard.writeText(value).then(success).catch(manual)}catch(_){ }
    }
    return Promise.resolve(manual());
  }
  function copyOrder(id){var o=findOrderDeep(id);if(!o){if(window.toast)window.toast('Không tìm thấy dữ liệu đơn để sao chép.',1);return false}return copyNow(buildCopyText(o),'thông tin đơn hàng')}
  function copyField(id,field,label){var o=findOrderDeep(id);if(!o){if(window.toast)window.toast('Không tìm thấy dữ liệu đơn để sao chép.',1);return false}return copyNow(o[field]||'',label||field)}
  var invoiceBank={bin:'970441',account:'941233979',name:'TẠ VŨ GIA KHANH',label:'VIB'};
  function invoiceEsc(v){return String(v==null?'':v).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
  function invoiceTimeVN(v){var s=String(v||'').trim();var m=s.match(/^(\d{1,2}:\d{2})/);return m?m[1]:s}
  function invoiceQr(due){return 'https://img.vietqr.io/image/'+invoiceBank.bin+'-'+invoiceBank.account+'-compact2.svg?amount='+encodeURIComponent(due)+'&accountName='+encodeURIComponent(invoiceBank.name)}
  function invoicePaymentTag(o){
    if(o.fullPaid)return 'Full Paid';
    if(o.settled)return 'Đã tất toán';
    var raw=String(o.payment||'').trim();
    if(/full|đủ tiền hoa|du tien hoa/i.test(raw))return 'Đủ tiền hoa';
    if(raw)return raw;
    return Number(o.paid||0)>0?'Đã cọc':'Chưa thanh toán';
  }
  function invoiceData(o){
    var cardQty=Math.max(1,Number(o.cardQty||1)),cardFee=o.card?(Number(o.cardFee)||cardQty*10000):0;
    var bannerQty=Math.max(1,Number(o.bannerQty||1)),bannerFee=o.banner?(bannerQty*35000):0;
    var charmFee=Number(o.charmFee||0),paperFee=Number(o.paperFee||0),vat=Number(o.vat||0);
    var accTotal=Number(o.accessoryTotal||0)||(cardFee+bannerFee+charmFee+paperFee);
    var shipPending=!!o.shipFeePending,shipFee=shipPending?0:Number(o.shipFee||0);
    var total=Number(o.totalDue)||Number(o.flowerTotal||0)+accTotal+vat+shipFee;
    var flowerTotal=o.flowerTotal!==undefined?Number(o.flowerTotal||0):Math.max(0,total-accTotal-vat-shipFee);
    var paid=Number(o.paid||0),due=Math.max(0,Number(o.debt)||0);
    var lines=[{label:'Giá hoa',value:vnd(flowerTotal)}];
    if(o.card)lines.push({label:'Thiệp × '+cardQty,value:vnd(cardFee)});
    if(o.banner)lines.push({label:'Banner × '+bannerQty,value:vnd(bannerFee)});
    if(charmFee)lines.push({label:'Đính charm',value:vnd(charmFee)});
    if(paperFee)lines.push({label:'Thay giấy',value:vnd(paperFee)});
    if(vat)lines.push({label:'VAT',value:vnd(vat)});
    lines.push({label:'Phí ship',value:shipPending?'Chưa nhập':vnd(shipFee),pending:shipPending});
    var receiveAt=[dateVN(o.date),invoiceTimeVN(o.time)].filter(Boolean).join(' · ')||'—';
    var shipping=String(o.shipping||'').trim()||'—';
    var address=String(o.address||'').trim();
    var shippingFull=address&&!/ghé lấy/i.test(shipping)?(shipping+' · '+address):shipping;
    return {
      o:o,
      lines:lines,
      total:total,
      paid:paid,
      payTag:invoicePaymentTag(o),
      due:due,
      qr:invoiceQr(due),
      receiveAt:receiveAt,
      shipping:shipping,
      address:address,
      shippingFull:shippingFull,
      phone:String(o.phone||'').trim()
    };
  }
  function invoiceStyles(){
    if(qs('#meeInvoiceStyles'))return;
    var style=document.createElement('style');style.id='meeInvoiceStyles';
    style.textContent=
      '#meeInvoicePreview{position:fixed;inset:0;z-index:1500;background:rgba(7,17,32,.72);backdrop-filter:blur(3px);display:flex;flex-direction:column;align-items:center;gap:10px;padding:12px 10px;overflow:auto;overscroll-behavior:contain}'+
      '#meeInvoicePreview .mee-invoice-toolbar{width:min(100%,420px);display:flex;gap:8px;flex-wrap:wrap;justify-content:center}'+
      '#meeInvoicePreview .mee-invoice-toolbar button{border:0;border-radius:9px;padding:9px 12px;font:600 13px -apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif;cursor:pointer;background:#fff;color:#0f3a68;box-shadow:0 2px 8px rgba(0,0,0,.14)}'+
      '#meeInvoicePreview .mee-invoice-toolbar button.primary{background:#103f82;color:#fff}'+
      '#meeInvoicePreview .mee-invoice-card{width:min(100%,420px);min-height:0;aspect-ratio:3/4;background:#fff;color:#0f172a;box-shadow:0 16px 44px rgba(5,15,32,.36);border-radius:12px;padding:12px 14px;display:flex;flex-direction:column;gap:6px;overflow:hidden;box-sizing:border-box;font:11px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif;font-variant-numeric:tabular-nums}'+
      '#meeInvoicePreview .mee-invoice-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding-bottom:6px;border-bottom:2.5px solid #103f82;position:relative}'+
      '#meeInvoicePreview .mee-invoice-head::after{content:"";position:absolute;right:0;bottom:-2.5px;width:28%;height:2.5px;background:#53a0ae}'+
      '#meeInvoicePreview .mee-invoice-brand-wrap{display:flex;align-items:center;gap:6px}'+
      '#meeInvoicePreview .mee-invoice-brand{font-size:19px;font-weight:800;letter-spacing:.06em;color:#002856;line-height:1}'+
      '#meeInvoicePreview .mee-invoice-head-right{text-align:right;min-width:0}'+
      '#meeInvoicePreview .mee-invoice-title{font-size:9.5px;font-weight:700;letter-spacing:.07em;color:#475569;line-height:1.15}'+
      '#meeInvoicePreview .mee-invoice-id{font-size:9px;color:#64748b;margin-top:1px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}'+
      '#meeInvoicePreview .mee-invoice-meta{background:#f8fafc;border:1px solid #dbe4f0;border-radius:8px;padding:6px 8px;display:flex;flex-direction:column;gap:4px}'+
      '#meeInvoicePreview .mee-invoice-meta-grid{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,.85fr);gap:6px}'+
      '#meeInvoicePreview .mee-invoice-kv{min-width:0}'+
      '#meeInvoicePreview .mee-invoice-k{display:block;font-size:8.5px;font-weight:700;letter-spacing:.05em;text-transform:uppercase;color:#64748b;line-height:1.15}'+
      '#meeInvoicePreview .mee-invoice-v{display:block;font-size:11px;font-weight:700;color:#0f172a;line-height:1.25;word-break:break-word}'+
      '#meeInvoicePreview .mee-invoice-v-soft{font-weight:600;color:#1e293b;font-size:10.5px;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}'+
      '#meeInvoicePreview .mee-invoice-flower-row{border-top:1px dashed #cbd5e1;padding-top:4px}'+
      '#meeInvoicePreview .mee-invoice-fin{display:flex;flex-direction:column;gap:1px}'+
      '#meeInvoicePreview .mee-invoice-line{display:flex;justify-content:space-between;align-items:baseline;gap:8px;padding:2px 0;border-bottom:1px solid #eef2f6;font-size:10.5px;color:#334155}'+
      '#meeInvoicePreview .mee-invoice-line b{text-align:right;color:#0f172a;font-weight:700;white-space:nowrap}'+
      '#meeInvoicePreview .mee-invoice-line .is-pending{color:#b45309;font-weight:700}'+
      '#meeInvoicePreview .mee-invoice-line.is-subtotal{border-top:1px dashed #cbd5e1;border-bottom:0;padding-top:3px;margin-top:1px;font-weight:600;color:#0f172a}'+
      '#meeInvoicePreview .mee-invoice-line.is-paid{border-bottom:0;padding-top:1px;padding-bottom:3px}'+
      '#meeInvoicePreview .mee-invoice-paytag{color:#64748b;font-size:9.5px;font-weight:500}'+
      '#meeInvoicePreview .mee-invoice-due{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:4px 8px;border-radius:7px;background:#eef4ff;border:1px solid #bfd3f2;color:#002856;font-size:12px;font-weight:800}'+
      '#meeInvoicePreview .mee-invoice-due.is-settled{background:#f0fdf4;border-color:#bbf7d0;color:#15803d}'+
      '#meeInvoicePreview .mee-invoice-due b{font-size:14px;white-space:nowrap}'+
      '#meeInvoicePreview .mee-invoice-pay-grid{flex:1;min-height:0;display:grid;grid-template-columns:minmax(0,.95fr) minmax(0,1.05fr);gap:8px;align-items:stretch}'+
      '#meeInvoicePreview .mee-invoice-pay-info{display:flex;flex-direction:column;justify-content:center;gap:6px;min-width:0}'+
      '#meeInvoicePreview .mee-invoice-bank-box{background:#f8fafc;border:1px solid #dbe4f0;border-radius:8px;padding:6px 7px;min-width:0}'+
      '#meeInvoicePreview .mee-invoice-bank-k{font-size:8.5px;font-weight:700;letter-spacing:.05em;text-transform:uppercase;color:#64748b}'+
      '#meeInvoicePreview .mee-invoice-bank-main{font-size:11.5px;font-weight:800;color:#002856;margin-top:2px;line-height:1.2}'+
      '#meeInvoicePreview .mee-invoice-bank-name{font-size:10px;font-weight:700;color:#1e293b;margin-top:1px}'+
      '#meeInvoicePreview .mee-invoice-bank-amt{font-size:10px;font-weight:700;color:#034884;margin-top:2px}'+
      '#meeInvoicePreview .mee-invoice-note{background:#fef3c7;border:1.5px solid #f59e0b;border-left:4px solid #d97706;border-radius:7px;padding:6px 7px;color:#78350f;font-size:10px;font-weight:700;line-height:1.3}'+
      '#meeInvoicePreview .mee-invoice-note-k{display:block;font-size:8.5px;letter-spacing:.05em;text-transform:uppercase;color:#92400e;margin-bottom:1px}'+
      '#meeInvoicePreview .mee-invoice-qr{display:flex;align-items:center;justify-content:center;min-height:0;background:#fff;border:1px solid #dbe4f0;border-radius:8px;padding:3px;overflow:hidden}'+
      '#meeInvoicePreview .mee-invoice-qr img{display:block;width:100%;height:100%;max-height:100%;object-fit:contain}'+
      '#meeInvoicePreview .mee-invoice-paid-box{flex:1;min-height:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;padding:12px;text-align:center;color:#15803d;font-size:13px;font-weight:700}'+
      '#meeInvoicePreview .mee-invoice-paid-box .mee-invoice-note{text-align:left;width:100%;box-sizing:border-box}'+
      '#meeInvoicePreview .mee-invoice-thanks{text-align:center;font-size:11px;font-weight:700;color:#002856;padding-top:1px}'+
      '@media(max-width:410px){#meeInvoicePreview .mee-invoice-card{padding:10px 11px;gap:5px}#meeInvoicePreview .mee-invoice-brand{font-size:17px}#meeInvoicePreview .mee-invoice-due b{font-size:13px}#meeInvoicePreview .mee-invoice-note{font-size:9.5px;padding:5px 6px}}'+
      '#meeInvoicePreview .mee-invoice-card.is-compact{gap:4px;padding:9px 11px}'+
      '#meeInvoicePreview .mee-invoice-card.is-compact .mee-invoice-head{padding-bottom:4px}'+
      '#meeInvoicePreview .mee-invoice-card.is-compact .mee-invoice-meta{padding:4px 7px;gap:2px}'+
      '#meeInvoicePreview .mee-invoice-card.is-compact .mee-invoice-v{font-size:10px;line-height:1.2}'+
      '#meeInvoicePreview .mee-invoice-card.is-compact .mee-invoice-v-soft{font-size:9.5px}'+
      '#meeInvoicePreview .mee-invoice-card.is-compact .mee-invoice-flower-row{padding-top:2px}'+
      '#meeInvoicePreview .mee-invoice-card.is-compact .mee-invoice-line{padding:1.5px 0;font-size:9.8px}'+
      '#meeInvoicePreview .mee-invoice-card.is-compact .mee-invoice-due{padding:3px 7px;font-size:11px}'+
      '#meeInvoicePreview .mee-invoice-card.is-compact .mee-invoice-due b{font-size:12.5px}'+
      '#meeInvoicePreview .mee-invoice-card.is-compact .mee-invoice-pay-info{gap:4px}'+
      '#meeInvoicePreview .mee-invoice-card.is-compact .mee-invoice-bank-box,#meeInvoicePreview .mee-invoice-card.is-compact .mee-invoice-note{padding:4px 6px}'+
      '#meeInvoicePreview .mee-invoice-card.is-compact .mee-invoice-note{font-size:9px;line-height:1.22}'+
      '@media print{@page{size:90mm 120mm;margin:0}body>*:not(#meeInvoicePreview){display:none!important}#meeInvoicePreview{position:static;display:block;background:#fff;padding:0;overflow:visible}#meeInvoicePreview .mee-invoice-toolbar{display:none!important}#meeInvoicePreview .mee-invoice-card{width:90mm;height:120mm;min-height:0;aspect-ratio:auto;box-shadow:none;border-radius:0;padding:4.5mm 5mm;gap:4px;font-size:10px;break-inside:avoid}}';
    document.head.appendChild(style);
  }
  function invoiceCanvas(data){
    var canvas=document.createElement('canvas');canvas.width=900;canvas.height=1200;var c=canvas.getContext('2d');
    c.fillStyle='#fff';c.fillRect(0,0,900,1200);c.textBaseline='top';
    function label(t,x,y,size,bold,color){c.font=(bold?'bold ':'')+size+'px Arial,sans-serif';c.fillStyle=color||'#0f172a';c.fillText(String(t||''),x,y)}
    function right(t,xRight,y,size,bold,color){c.font=(bold?'bold ':'')+size+'px Arial,sans-serif';c.fillStyle=color||'#0f172a';c.fillText(String(t||''),xRight-c.measureText(String(t||'')).width,y)}
    function fit(t,max,size,bold){t=String(t||'');c.font=(bold?'bold ':'')+size+'px Arial,sans-serif';var orig=t;while(c.measureText(t).width>max&&t.length>1)t=t.slice(0,-2);return t===orig?t:t+'…'}
    function wrap(t,max,size,bold,maxLines){
      t=String(t||'').trim();if(!t)return['—'];
      c.font=(bold?'bold ':'')+size+'px Arial,sans-serif';
      var words=t.split(/\s+/),lines=[],cur='';
      for(var i=0;i<words.length;i++){
        var next=cur?(cur+' '+words[i]):words[i];
        if(c.measureText(next).width<=max){cur=next}
        else{if(cur){lines.push(cur);cur=words[i]}else{lines.push(fit(words[i],max,size,bold));cur=''}}
        if(lines.length===maxLines){if(cur||i<words.length-1)lines[maxLines-1]=fit(lines[maxLines-1]+' '+cur,max,size,bold);return lines}
      }
      if(cur)lines.push(cur);
      return lines.slice(0,maxLines);
    }
    function roundRect(x,y,w,h,r,fill,stroke,lw){
      c.beginPath();c.moveTo(x+r,y);c.lineTo(x+w-r,y);c.quadraticCurveTo(x+w,y,x+w,y+r);c.lineTo(x+w,y+h-r);c.quadraticCurveTo(x+w,y+h,x+w-r,y+h);c.lineTo(x+r,y+h);c.quadraticCurveTo(x,y+h,x,y+h-r);c.lineTo(x,y+r);c.quadraticCurveTo(x,y,x+r,y);c.closePath();
      if(fill){c.fillStyle=fill;c.fill()}
      if(stroke){c.strokeStyle=stroke;c.lineWidth=lw||1.5;c.stroke()}
    }
    label('MEEHOASG',48,38,44,true,'#002856');
    right('PHIẾU XÁC NHẬN ĐƠN HÀNG',852,40,18,true,'#475569');
    right('Mã đơn: '+(data.o.id||''),852,66,17,false,'#64748b');
    c.fillStyle='#103f82';c.fillRect(48,96,580,5);
    c.fillStyle='#53a0ae';c.fillRect(628,96,224,5);

    var shipLines=wrap(data.shippingFull,640,20,false,2);
    var flowerLines=wrap(data.o.flower||'Hoa theo đơn',670,21,true,2);
    var metaH=112+(shipLines.length-1)*24+(flowerLines.length-1)*26+24;
    roundRect(48,114,804,metaH,14,'#f8fafc','#dbe4f0',1.5);
    label('NGƯỜI NHẬN',68,128,14,true,'#64748b');
    var recipient=(data.o.customer||'Khách hàng')+(data.phone?' · '+data.phone:'');
    label(fit(recipient,450,23,true),68,148,23,true,'#0f172a');
    label('NGÀY GIỜ NHẬN',548,128,14,true,'#64748b');
    label(fit(data.receiveAt,284,22,true),548,148,22,true,'#0f172a');

    var my=186;
    label('Hình thức:',68,my,19,true,'#475569');
    for(var si=0;si<shipLines.length;si++)label(shipLines[si],180,my+si*24,20,false,'#0f172a');
    my+=shipLines.length*24+10;
    c.strokeStyle='#cbd5e1';c.setLineDash([5,4]);c.lineWidth=1.5;c.beginPath();c.moveTo(68,my);c.lineTo(832,my);c.stroke();c.setLineDash([]);
    my+=10;
    label('Mẫu hoa:',68,my,19,true,'#475569');
    for(var fi=0;fi<flowerLines.length;fi++)label(flowerLines[fi],165,my+fi*26,21,true,'#0f172a');

    var fy=114+metaH+18;
    var step=data.lines.length<=3?35:29;
    for(var li=0;li<data.lines.length;li++){
      var ln=data.lines[li];
      label(ln.label,54,fy,21,false,'#334155');
      right(ln.value,846,fy,21,true,ln.pending?'#b45309':'#0f172a');
      c.strokeStyle='#eef2f6';c.lineWidth=1.5;c.beginPath();c.moveTo(54,fy+step-6);c.lineTo(846,fy+step-6);c.stroke();
      fy+=step;
    }
    c.strokeStyle='#cbd5e1';c.setLineDash([5,4]);c.beginPath();c.moveTo(54,fy-4);c.lineTo(846,fy-4);c.stroke();c.setLineDash([]);
    fy+=4;
    label('Tổng đơn',54,fy,22,true,'#0f172a');
    right(vnd(data.total),846,fy,22,true,'#0f172a');
    fy+=32;
    label(fit('Đã thanh toán ('+data.payTag+')',580,21,false),54,fy,21,false,'#475569');
    right(vnd(data.paid),846,fy,21,true,'#0f172a');
    fy+=34;
    roundRect(48,fy,804,54,12,data.due?'#eef4ff':'#f0fdf4',data.due?'#bfd3f2':'#bbf7d0',1.5);
    label('Còn thanh toán',68,fy+14,25,true,data.due?'#002856':'#15803d');
    right(vnd(data.due),832,fy+11,30,true,data.due?'#002856':'#15803d');

    var bottomTop=fy+68,bottomMax=1136;
    return {canvas:canvas,ctx:c,label:label,right:right,wrap:wrap,roundRect:roundRect,bottomTop:bottomTop,bottomMax:bottomMax};
  }
  function invoiceDownload(data,share){
    function finish(qrImg){
      try{
        var art=invoiceCanvas(data),c=art.ctx,top=art.bottomTop,avail=Math.max(220,art.bottomMax-top);
        if(data.due&&qrImg){
          var qrBoxX=466,qrBoxW=386,qrBoxH=Math.min(430,avail);
          art.roundRect(qrBoxX,top,qrBoxW,qrBoxH,14,'#ffffff','#dbe4f0',1.5);
          var pad=10,maxW=qrBoxW-pad*2,maxH=qrBoxH-pad*2;
          var iw=qrImg.naturalWidth||540,ih=qrImg.naturalHeight||640;
          var scale=Math.min(maxW/iw,maxH/ih),dw=iw*scale,dh=ih*scale;
          c.drawImage(qrImg,qrBoxX+(qrBoxW-dw)/2,top+(qrBoxH-dh)/2,dw,dh);

          var bankH=132;
          art.roundRect(48,top+10,398,bankH,14,'#f8fafc','#dbe4f0',1.5);
          art.label('CHUYỂN KHOẢN',68,top+24,15,true,'#64748b');
          art.label(invoiceBank.label+' · '+invoiceBank.account,68,top+48,25,true,'#002856');
          art.label(invoiceBank.name,68,top+82,21,true,'#1e293b');
          art.label('Số tiền: '+vnd(data.due),68,top+110,20,true,'#034884');

          var noteY=top+10+bankH+16,noteH=158;
          art.roundRect(48,noteY,398,noteH,12,'#fef3c7','#f59e0b',2);
          c.fillStyle='#d97706';c.fillRect(48,noteY+4,8,noteH-8);
          art.label('LƯU Ý QUAN TRỌNG',70,noteY+16,16,true,'#92400e');
          art.label('Thanh toán xong quý khách',70,noteY+46,21,true,'#78350f');
          art.label('vui lòng gửi ảnh bill để',70,noteY+76,21,true,'#78350f');
          art.label('tiệm xác nhận giao dịch.',70,noteY+106,21,true,'#78350f');
        }else{
          art.roundRect(48,top+20,804,220,16,'#f0fdf4','#bbf7d0',2);
          art.label('✓ Đơn hàng đã thanh toán đủ',220,top+78,34,true,'#15803d');
          art.roundRect(120,top+142,660,72,10,'#fef3c7','#f59e0b',1.5);
          art.label('Thanh toán xong quý khách vui lòng gửi ảnh bill để tiệm xác nhận.',152,top+166,20,true,'#78350f');
        }
        var thanks='MEEHOASG xin cảm ơn Quý khách 💕';
        c.font='bold 24px Arial,sans-serif';
        art.label(thanks,(900-c.measureText(thanks).width)/2,1152,24,true,'#002856');
        art.canvas.toBlob(function(blob){
          if(!blob){if(window.toast)toast('Không tạo được ảnh hóa đơn.',1);return}
          var filename='Meehoa-'+String(data.o.id||'hoa-don').replace(/[^a-zA-Z0-9-]/g,'')+'.png';
          if(share&&navigator.share&&navigator.canShare){var file=new File([blob],filename,{type:'image/png'});if(navigator.canShare({files:[file]})){navigator.share({files:[file],title:'Hóa đơn MEEHOASG'}).catch(function(){});return}}
          var url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download=filename;document.body.appendChild(a);a.click();a.remove();setTimeout(function(){URL.revokeObjectURL(url)},60000);
        },'image/png');
      }catch(e){if(window.toast)toast('Không tạo được ảnh hóa đơn. Hãy thử In / Lưu PDF.',1)}
    }
    if(!data.due){finish(null);return}
    var image=new Image();image.crossOrigin='anonymous';image.onload=function(){finish(image)};
    image.onerror=function(){if(window.toast)toast('Không tải được mã QR. Vui lòng kiểm tra mạng.',1)};image.src=data.qr;
  }
  function closeInvoice(){var layer=qs('#meeInvoicePreview');if(layer)layer.remove();document.body.style.overflow=''}
  function printInvoice(id){
    var o=findOrderDeep(id);if(!o){if(window.toast)toast('Không tìm thấy đơn hàng.',1);return}
    closeInvoice();invoiceStyles();var data=invoiceData(o),layer=document.createElement('div');layer.id='meeInvoicePreview';layer.setAttribute('role','dialog');layer.setAttribute('aria-label','Hóa đơn MEEHOASG');
    var finHtml=data.lines.map(function(ln){
      return '<div class="mee-invoice-line"><span>'+invoiceEsc(ln.label)+'</span><b'+(ln.pending?' class="is-pending"':'')+'>'+invoiceEsc(ln.value)+'</b></div>';
    }).join('');
    var noteHtml='<div class="mee-invoice-note"><span class="mee-invoice-note-k">Lưu ý quan trọng</span>Thanh toán xong quý khách vui lòng gửi ảnh bill để tiệm xác nhận giao dịch.</div>';
    var payZone=data.due
      ?'<div class="mee-invoice-pay-grid"><div class="mee-invoice-pay-info"><div class="mee-invoice-bank-box"><div class="mee-invoice-bank-k">Chuyển khoản</div><div class="mee-invoice-bank-main">'+invoiceEsc(invoiceBank.label)+' · '+invoiceEsc(invoiceBank.account)+'</div><div class="mee-invoice-bank-name">'+invoiceEsc(invoiceBank.name)+'</div><div class="mee-invoice-bank-amt">Số tiền: '+invoiceEsc(vnd(data.due))+'</div></div>'+noteHtml+'</div><div class="mee-invoice-qr"><img crossorigin="anonymous" src="'+invoiceEsc(data.qr)+'" alt="Mã QR chuyển khoản VIB"></div></div>'
      :'<div class="mee-invoice-paid-box"><div>✓ Đơn hàng đã thanh toán đủ.</div>'+noteHtml+'</div>';
    var brandMark='<svg viewBox="0 0 256 256" width="24" height="24" aria-hidden="true"><path d="M147.5 134.75L146.25 129.75L145 126.5V125.75L142.75 119.75L141.5 117.5L140.25 116.25L137.75 115L136.75 114.75L134.75 115L132.75 116.25L128.5 120.5L121.5 129.25L117.25 120.75L115 118.25L113.75 117.5L110.5 117.25L108.25 118.25L105.5 120.75L102.75 124.25L102.25 123.75V122.75L101.25 119.25L100 117.75L99 117.25L96.5 117.5L95 118.75L94.5 119.75L94.25 122.25L94.75 124.5V126.5L95 126.75V128.75L95.25 129L96.25 139L97 141.25L98.25 142H100.25L102 140.75L105.5 134L109.75 125.5L111.25 124.25L113.25 124.5L114.5 125.75L116.25 130L118.5 136.75L120 139.25L122.25 140.5L124.75 140L126.75 138.25L130.25 132.5L135 124.25L137 122.5L139 122.75L140.25 124.25L142 128.75L143 133.75L144 136.5L145.5 138H147L147.75 137.5Z" fill="#002856" transform="translate(128 128) scale(3.1) translate(-128 -128)"/><circle cx="156.99" cy="140.7" r="4.63" fill="#53a0ae" transform="translate(128 128) scale(3.1) translate(-128 -128)"/></svg>';
    var isCompact=data.lines.length>=5||String(o.flower||'').length>55||data.shippingFull.length>48;
    layer.innerHTML=
      '<div class="mee-invoice-toolbar"><button type="button" data-invoice-close>← Về đơn hàng</button><button type="button" class="primary" data-invoice-download>Tải ảnh</button><button type="button" data-invoice-share>Chia sẻ</button><button type="button" data-invoice-print>In / Lưu PDF</button></div>'+
      '<div class="mee-invoice-card'+(isCompact?' is-compact':'')+'">'+
        '<div class="mee-invoice-head"><div class="mee-invoice-brand-wrap">'+brandMark+'<div class="mee-invoice-brand">MEEHOASG</div></div><div class="mee-invoice-head-right"><div class="mee-invoice-title">PHIẾU XÁC NHẬN ĐƠN HÀNG</div><div class="mee-invoice-id">Mã đơn: '+invoiceEsc(o.id)+'</div></div></div>'+
        '<div class="mee-invoice-meta">'+
          '<div class="mee-invoice-meta-grid">'+
            '<div class="mee-invoice-kv"><span class="mee-invoice-k">Người nhận</span><span class="mee-invoice-v">'+invoiceEsc(o.customer||'Khách hàng')+(data.phone?' · '+invoiceEsc(data.phone):'')+'</span></div>'+
            '<div class="mee-invoice-kv"><span class="mee-invoice-k">Ngày giờ nhận</span><span class="mee-invoice-v">'+invoiceEsc(data.receiveAt)+'</span></div>'+
          '</div>'+
          '<div class="mee-invoice-kv"><span class="mee-invoice-k">Hình thức nhận hoa</span><span class="mee-invoice-v mee-invoice-v-soft">'+invoiceEsc(data.shippingFull)+'</span></div>'+
          '<div class="mee-invoice-kv mee-invoice-flower-row"><span class="mee-invoice-k">Mẫu hoa</span><span class="mee-invoice-v mee-invoice-v-soft">'+invoiceEsc(o.flower||'Hoa theo đơn')+'</span></div>'+
        '</div>'+
        '<div class="mee-invoice-fin">'+
          finHtml+
          '<div class="mee-invoice-line is-subtotal"><span>Tổng đơn</span><b>'+invoiceEsc(vnd(data.total))+'</b></div>'+
          '<div class="mee-invoice-line is-paid"><span>Đã thanh toán <span class="mee-invoice-paytag">('+invoiceEsc(data.payTag)+')</span></span><b>'+invoiceEsc(vnd(data.paid))+'</b></div>'+
          '<div class="mee-invoice-due'+(data.due?'':' is-settled')+'"><span>Còn thanh toán</span><b>'+invoiceEsc(vnd(data.due))+'</b></div>'+
        '</div>'+
        payZone+
        '<div class="mee-invoice-thanks">MEEHOASG xin cảm ơn Quý khách 💕</div>'+
      '</div>';
    document.body.appendChild(layer);document.body.style.overflow='hidden';qs('[data-invoice-close]',layer).onclick=closeInvoice;qs('[data-invoice-download]',layer).onclick=function(){invoiceDownload(data,false)};qs('[data-invoice-share]',layer).onclick=function(){invoiceDownload(data,true)};qs('[data-invoice-print]',layer).onclick=function(){window.print()};layer.addEventListener('click',function(e){if(e.target===layer)closeInvoice()});
  }
  function patchInvoiceButton(){var ov=qs('#overlay'),id=drawerOrderId();if(!ov||!id||qs('[data-mee-print-invoice]',ov))return;var actions=qs('.order-actions',ov);if(!actions)return;var btn=document.createElement('button');btn.type='button';btn.className='btn secondary';btn.textContent='▣ In hóa đơn + QR';btn.dataset.meePrintInvoice=id;btn.addEventListener('click',function(){printInvoice(id)});actions.appendChild(btn)}
  function wrapCopy(){if(!window.MEEOPS7)return;MEEOPS7.copyOrderById=copyOrder;MEEOPS7.copyOrderField=copyField;MEEOPS7._meeCopy365=true}
  function patchCreatedCopy(){
    var btn=qs('#copyCreated'),ov=qs('#overlay');if(!btn||!ov)return;
    btn.dataset.meeCopyFixed365='1';
    btn.removeAttribute('onclick');
    btn.onclick=function(e){if(e){e.preventDefault();e.stopPropagation()}var pre=qs('pre',ov);var text=pre?pre.textContent||pre.innerText||'':'';return copyNow(text,'thông tin đơn hàng')};
  }
  function bindCopyTargets(){
    var ov=qs('#overlay');if(!ov)return;
    qsa('[onclick*="copyOrderById"]',ov).forEach(function(el){
      if(el.dataset.meeCopyBound365==='1')return;
      var code=el.getAttribute('onclick')||'',m=code.match(/copyOrderById\(['"]([^'"]+)['"]\)/);if(!m)return;
      el.dataset.meeCopyBound365='1';el.dataset.meeCopyOrderId=m[1];el.removeAttribute('onclick');el.style.cursor='pointer';
      el.addEventListener('click',function(e){e.preventDefault();e.stopPropagation();copyOrder(m[1])});
    });
    qsa('[onclick*="copyOrderField"]',ov).forEach(function(el){
      if(el.dataset.meeCopyBound365==='1')return;
      var code=el.getAttribute('onclick')||'',m=code.match(/copyOrderField\(['"]([^'"]+)['"]\s*,\s*['"]([^'"]+)['"](?:\s*,\s*['"]([^'"]*)['"])?\)/);if(!m)return;
      el.dataset.meeCopyBound365='1';el.dataset.meeCopyOrderId=m[1];el.removeAttribute('onclick');el.setAttribute('role','button');el.setAttribute('tabindex','0');el.style.cursor='pointer';
      var run=function(e){if(e){e.preventDefault();e.stopPropagation()}copyField(m[1],m[2],m[3]||m[2])};
      el.addEventListener('click',run);el.addEventListener('keydown',function(e){if(e.key==='Enter'||e.key===' ')run(e)});
    });
  }
  function patchCopyActions(){patchCreatedCopy();wrapCopy();bindCopyTargets();patchInvoiceButton()}
  // An edit tap has one owner. Consume it before any copy handlers can run.
  function delegatedEditTap(e){
    var edit=e.target&&e.target.closest?e.target.closest('#overlay [data-mee-order-action="edit"]'):null;
    if(!edit||!window.MEEOPS7||typeof MEEOPS7.openOrderForm!=='function')return;
    var code=edit.getAttribute('onclick')||'',match=code.match(/openOrderForm\(['"]([^'"]+)['"]\)/);
    if(!match)return;
    e.preventDefault();e.stopImmediatePropagation();
    MEEOPS7.openOrderForm(match[1]);
  }
  function delegatedCopyTap(e){
    var target=e.target&&e.target.closest?e.target.closest('#copyCreated,[onclick*="copyOrderById"],[onclick*="copyOrderField"]'):null;if(!target)return;
    if(target.id==='copyCreated'){e.preventDefault();e.stopImmediatePropagation();var pre=qs('#overlay pre');return copyNow(pre?pre.textContent||pre.innerText||'':'','thông tin đơn hàng')}
    var code=target.getAttribute('onclick')||'',m=code.match(/copyOrderById\(['"]([^'"]+)['"]\)/);if(m){e.preventDefault();e.stopImmediatePropagation();return copyOrder(m[1])}
    var f=code.match(/copyOrderField\(['"]([^'"]+)['"]\s*,\s*['"]([^'"]+)['"](?:\s*,\s*['"]([^'"]*)['"])?\)/);if(f){e.preventDefault();e.stopImmediatePropagation();return copyField(f[1],f[2],f[3]||f[2])}
  }

  function drawerOrderId(){
    var ov=qs('#overlay');if(!ov)return'';
    var drawer=qs('[data-mee-order-id]',ov);if(drawer&&drawer.dataset.meeOrderId)return drawer.dataset.meeOrderId;
    var bound=qs('[data-mee-copy-order-id]',ov);if(bound)return bound.dataset.meeCopyOrderId||'';
    var copy=qs('[onclick*="copyOrderById"]',ov);if(copy){var m=(copy.getAttribute('onclick')||'').match(/copyOrderById\(['"]([^'"]+)/);if(m)return m[1]}
    var field=qs('[onclick*="copyOrderField"]',ov);if(field){var f=(field.getAttribute('onclick')||'').match(/copyOrderField\(['"]([^'"]+)/);if(f)return f[1]}
    return'';
  }
  async function executeSoftDelete(o,reasonCode,reason,btn){
    var reqId=(typeof crypto!=='undefined'&&crypto.randomUUID)?crypto.randomUUID():('del-'+Date.now());
    var old=btn?btn.textContent:'';
    if(btn){btn.disabled=true;btn.textContent='Đang xóa…';}
    try{
      var j;
      if(typeof window.gas==='function'){
        j=await window.gas('deleteOrder',{orderId:o.id,expectedUpdatedAt:o.updatedAt||'',reason:reason,reasonCode:reasonCode,requestId:reqId});
      }else{
        var r=await fetch(DELETE_URL,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:S.token,orderId:o.id,expectedUpdatedAt:o.updatedAt||'',reason:reason,reasonCode:reasonCode,requestId:reqId})});
        j=await r.json();
      }
      if(!j||!j.ok)throw new Error((j&&j.message)||'Không xóa được đơn.');
      if(window.S&&S.orders&&typeof S.orders.delete==='function')S.orders.delete(o.id);
      if(window.S&&S.dirty){['getOrders','getProductionOrders','getDashboardSummary','getDebtReview','getKpi','getFlowerInventory','getSettlementQueue'].forEach(function(k){S.dirty.add(k)});}
      if(window.MEEOPS7&&MEEOPS7.closeOverlay)MEEOPS7.closeOverlay();
      if(window.toast)window.toast(j.message||'Đã chuyển đơn vào Thùng rác.');
      if(window.loadPage&&S.page)window.loadPage(S.page,true);
      return true;
    }catch(e){
      if(window.toast)window.toast((e&&e.message)||'Không xóa được đơn.',1);
      if(btn){btn.disabled=false;btn.textContent=old;}
      throw e;
    }
  }
  async function requestDelete(id,btn){
    if(!id||!window.S||!S.token)return;
    var o=findOrderDeep(id);
    if(!o){if(window.toast)window.toast('Không tìm thấy đơn hàng.',1);return;}
    if(o.canDelete===false){if(window.toast)window.toast('Bạn không có quyền xóa đơn hàng này.',1);return;}
    if(window.MEE_UI_V3&&typeof window.MEE_UI_V3.openDeleteDialog==='function'){
      window.MEE_UI_V3.openDeleteDialog(o,function(payload){
        return executeSoftDelete(o,payload.reasonCode,payload.reason,btn);
      });
      return;
    }
    if(window.toast)window.toast('Không thể mở hộp thoại xác nhận xóa.',1);
  }
  function patch(){patchOrderForm();patchCopyActions()}
  function init(){
    window.MEE_ORDER_FORM_ENHANCE=patchOrderForm;
    window.MEE_COPY_ACTIONS_SYNC=patchCopyActions;
    window.MEE_CLOSE_INVOICE=closeInvoice;
    window.MEE_PRINT_INVOICE=printInvoice;
    window.MEE_FIND_ORDER=findOrderDeep;
    patch();
    if(!document.documentElement.dataset.meeDeleteDelegateV2){document.documentElement.dataset.meeDeleteDelegateV2='1';document.addEventListener('click',function(event){var button=event.target.closest&&event.target.closest('[data-mee-delete-order]');if(!button)return;if(!window.S||!S.user||!['ADMIN','SALE','THO_OPS'].includes(S.user.role))return;event.preventDefault();requestDelete(button.dataset.meeDeleteOrder,button);});}
    if(!document.documentElement.dataset.meeCopyDelegate365){document.documentElement.dataset.meeCopyDelegate365='1';document.addEventListener('click',delegatedEditTap,true);document.addEventListener('click',delegatedCopyTap,true)}
    if(window.MEEOPS7)wrapCopy();
    // Drawer, creation confirmation and order form invoke their canonical render hooks directly.
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',init);else init();
})();
