const $=s=>document.querySelector(s);let user,editId;
const el=(tag,text,props)=>Object.assign(document.createElement(tag),{textContent:text,...props});
const say=t=>$('#msg').textContent=t;
async function api(url,method='GET',body){
 const r=await fetch('/api/'+url,{method,headers:body&&{'Content-Type':'application/json'},body:body&&JSON.stringify(body)});
 const d=await r.json().catch(()=>({}));if(!r.ok)throw Error(d.error||(r.status===404?'Сервер табылган жок (404). Сайтты Render сервисинин дареги аркылуу ачыңыз.':'Ката: '+r.status));return d;
}
const run=f=>async(...a)=>{try{say('');await f(...a);}catch(e){say(e.message);}};
const button=(text,f)=>el('button',text,{onclick:run(f)});
const load=run(async()=>{
 const view=$('#view').value,p=new URLSearchParams({q:$('#q').value,category:$('#cat').value,sort:$('#sort').value});
 if(view)p.set(view,1);
 const rows=await api('products?'+p);
 $('#list').replaceChildren(...rows.map(x=>{
  const c=el('div','',{className:'card'});
  c.append(el('small',x.category+' · '+x.seller),el('h3',x.title),el('p',x.description),el('b',x.price+' сом'));
  if(!view&&x.seller_id!==user?.id){const act=f=>()=>{if(!user){$('#auth').open=true;$('#auth').scrollIntoView();return say('Алгач кириңиз');}return f();};
   c.append(button('Сатып алуу',act(async()=>{await api('orders','POST',{product_id:x.id});say('Заказ берилди. Сатуучу менен чатта сүйлөшүңүз.');await openChat(x.id,user.id,x.title);})),button('Жазуу',act(()=>openChat(x.id,user.id,x.title))));}
  if(view==='mine')c.append(el('p','Статус: '+x.status),button('Өзгөртүү',()=>{editId=x.id;for(const k of ['title','category','price','description'])$('#pf')[k].value=x[k];$('#add').open=true;$('#add').scrollIntoView();}),button('Өчүрүү',async()=>{await api('products/'+x.id,'DELETE');await load();}));
  if(view==='pending')for(const [t,status] of [['Ырастоо','active'],['Четке кагуу','rejected']])c.append(button(t,async()=>{await api('admin/products/'+x.id,'POST',{status});await load();}));
  return c;
 }));
 if(!rows.length)say('Азырынча товар жок');
});
const init=run(async()=>{
 const d=await api('me');user=d.user;
 for(const s of ['#cat','#pc'])if($(s).options.length<2)d.categories.forEach(c=>$(s).append(new Option(c)));
 const seller=user&&user.role!=='buyer';
 $('#auth').hidden=!!user;$('#add').hidden=!seller;
 $('#view').replaceChildren(new Option('Базар',''));
 $('#tabs').hidden=!user;$('#chat').close();
 if(seller)$('#view').append(new Option('Менин товарларым','mine'));
 if(user?.role==='admin')$('#view').append(new Option('Текшерүү (админ)','pending'));
 $('#who').replaceChildren(...user?[el('span',user.name+' ('+user.role+')'),button('Чыгуу',async()=>{await api('logout','POST');await init();})]:[]);
 await load();
});
$('#af').onsubmit=run(async e=>{e.preventDefault();const action=e.submitter?.value||'login';await api(action,'POST',Object.fromEntries(new FormData(e.target)));e.target.reset();await init();});
$('#pf').onsubmit=run(async e=>{e.preventDefault();await api('products'+(editId?'/'+editId:''),editId?'PUT':'POST',Object.fromEntries(new FormData(e.target)));editId=null;e.target.reset();await load();say('Сакталды. Админ ырастагандан кийин базарда көрүнөт.');});
$('#q').oninput=load;for(const s of ['#cat','#sort','#view'])$(s).onchange=load;
let chat;
const messages=run(async()=>{
 if(!chat)return;const c=chat,rows=await api(c.url);if(c!==chat||c.last===rows.at(-1)?.id)return;c.last=rows.at(-1)?.id;
 $('#msgs').replaceChildren(...rows.map(m=>el('p',m.body,{className:m.sender_id===user.id?'me':''})));$('#msgs').scrollTop=1e9;
});
async function openChat(pid,buyer,title){chat={url:'chats/'+pid+'/'+buyer};$('#ct').textContent=title;$('#msgs').replaceChildren();$('#chat').showModal();await messages();}
$('#cf').onsubmit=async e=>{e.preventDefault();const i=$('#cf').body_,text=i.value;try{await api(chat.url,'POST',{body:text});i.value='';await messages();}catch(err){alert(err.message);}};
$('#close').onclick=()=>$('#chat').close();$('#chat').onclose=()=>chat=null;
setInterval(messages,3000);
const ST={new:'Жаңы',accepted:'Кабыл алынды',done:'Бүттү',cancelled:'Жокко чыгарылды'};
const card=(...kids)=>{const c=el('div','',{className:'card'});c.append(...kids);return c;};
const orders=run(async()=>{
 const rows=await api('orders');
 $('#list').replaceChildren(...rows.map(o=>{
  const seller=o.seller_id===user.id,c=card(el('small',seller?'Сатуу':'Сатып алуу'),el('h3',o.title),el('b',o.price+' сом'),el('p',ST[o.status]));
  const set=(t,status)=>c.append(button(t,async()=>{await api('orders/'+o.id,'POST',{status});await orders();}));
  if(o.status==='new'){if(seller)set('Кабыл алуу','accepted');set('Жокко чыгаруу','cancelled');}
  if(o.status==='accepted'&&!seller)set('Товарды алдым','done');
  c.append(button('Чат',()=>openChat(o.product_id,o.buyer_id,o.title)));return c;
 }));say(rows.length?'':'Заказ жок');
});
const chats=run(async()=>{
 const rows=await api('chats');
 $('#list').replaceChildren(...rows.map(x=>card(el('h3',x.title),el('small','Сатып алуучу: '+x.buyer),el('p',x.body),button('Ачуу',()=>openChat(x.product_id,x.buyer_id,x.title)))));
 say(rows.length?'':'Билдирүү жок');
});
$('#home').onclick=()=>{say('');load();};$('#myorders').onclick=orders;$('#mychats').onclick=chats;
init();
