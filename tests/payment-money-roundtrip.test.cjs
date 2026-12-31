const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');

for(const filename of ['html','cloudflare-migration/public/html']){
 const ui=fs.readFileSync(filename,'utf8');
 const start=ui.indexOf('function paymentMoneyValue('),end=ui.indexOf('function moneyDigits(',start);
 const c={attr:v=>String(v),Intl};
 vm.createContext(c);vm.runInContext(ui.slice(start,end),c);
 test(filename+': paid amounts round-trip through actual edit form without multiplication',()=>{
  for(const [label,expected] of [
   ['Đã thanh toán 1184000.00 đ',1184000],
   ['Đã thanh toán 1184000 đ',1184000],
   ['Đã cọc 1.184.000 đ',1184000],
   ['Đã thanh toán 1,184,000 đ',1184000],
   ['Đã cọc 1.184.000,00 đ',1184000],
   ['Đã cọc 1184000.50 đ',1184000.5],
   ['Đã cọc 62k',62000],['Đã cọc 1,2tr',1200000],
   ['Đã cọc 500 đ',500]
  ]){
   const markup=c.paymentFields(label,false,[]);
   assert.match(markup,/<option value="deposit" selected>/,label);
   const value=markup.match(/name="depositAmount"[^>]*value="([^"]*)"/)[1];
   assert.equal(c.paymentMoneyValue(value),expected,label);
   const normalized='Đã cọc '+new Intl.NumberFormat('vi-VN').format(c.paymentMoneyValue(value))+' đ';
   assert.equal(c.paymentMoneyValue(c.paymentAmountInput(normalized)),expected,'second edit: '+label);
  }
 });
 test(filename+': full paid, flower-only, and unpaid payment type unchanged',()=>{
  for(const [label,full,type] of [
   ['Đã thanh toán toàn bộ đơn',true,'full_order'],
   ['Đã thanh toán đủ tiền hoa (Full)',false,'full'],
   ['Chưa thanh toán',false,'unpaid']
  ])assert.ok(c.paymentFields(label,full,[]).includes('<option value="'+type+'" selected>'));
 });
 test(filename+': pasting raw decimal payment is safe, regular integer input still works',()=>{
  let el={name:'depositAmount',value:'1184000.00'};c.formatMoneyInput(el,{inputType:'insertFromPaste'});assert.equal(el.value,'1.184.000');
  el={name:'depositAmount',value:'1184000.00'};c.formatMoneyInput(el);assert.equal(el.value,'1.184.000');
  el={name:'depositAmount',value:'1184000.50'};c.formatMoneyInput(el,{inputType:'insertFromPaste'});c.formatMoneyInput(el);assert.equal(c.paymentMoneyValue(el.value),1184000.5);
  el={name:'depositAmount',value:'1184000'};c.formatMoneyInput(el,{inputType:'insertText'});assert.equal(el.value,'1.184.000');
  el={name:'shipFee',value:'64.000'};c.formatMoneyInput(el);assert.equal(el.value,'64.000');
  assert.ok(Number.isNaN(c.paymentMoneyValue('1.2.3')));
 });
}
