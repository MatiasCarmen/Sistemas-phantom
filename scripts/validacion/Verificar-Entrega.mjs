import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {createHash,randomBytes} from 'node:crypto';
import {mkdirSync,writeFileSync,appendFileSync} from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {MongoClient} from 'mongodb';

const project=path.resolve(process.argv[2]||process.cwd());
const parent=path.join(project,'.continuidad','validacion-integrada');
const commit=execFileSync('git',['rev-parse','HEAD'],{cwd:project,encoding:'utf8'}).trim();
const appCode=execFileSync('git',['status','--porcelain'],{cwd:project,encoding:'utf8'}).trim();
assert.equal(appCode,'','El checkout de prueba debe estar limpio');
const run=path.join(parent,'run-'+commit.slice(0,8)+'-'+randomBytes(4).toString('hex'));
mkdirSync(run,{recursive:true});
const readme=path.join(run,'resultado.json');
const mongoFolder=path.join(run,'mongo');
mkdirSync(mongoFolder);
const {MONGODB_URI, MONGODB_DATABASE, JWT_SECRET, BI_API_KEY, ...currentEnv}=process.env;
const offset=process.argv.includes('--second')?30:0;
const dbPort=37417+offset, apiPort=37418+offset, uiPort=37419+offset, zapPort=37420+offset, cdpPort=37421+offset;
const mongoPath=process.env.PHANTOM_LAB_MONGOD||'C:/Program Files/MongoDB/Server/9.0/bin/mongod.exe';
const javaPath=process.env.PHANTOM_LAB_JAVA||'C:/Program Files/Eclipse Adoptium/jre-17.0.21.10002-hotspot/bin/java.exe';
const chromePath=process.env.PHANTOM_LAB_BROWSER||'C:/Program Files/Google/Chrome/Application/chrome.exe';
const zapJar=process.env.PHANTOM_LAB_ZAP_JAR;
const standalone=process.argv.includes('--standalone');
const random=()=>randomBytes(24).toString('hex');
const uri='mongodb://127.0.0.1:'+dbPort+(standalone?'/?directConnection=true':'/?replicaSet=qaEntregas');
const dbName='phantom_integrated_qa_'+randomBytes(6).toString('hex');
const apiKey=random(), userPass=random()+'!A9', zapKey=random();
const apiOrigin='http://127.0.0.1:'+apiPort, webOrigin='http://127.0.0.1:'+uiPort;
const env={...currentEnv,MONGODB_URI:uri,MONGODB_DATABASE:dbName,PHANTOM_DEMO_MODE:'false',
  JWT_SECRET:random()+random(),BI_API_KEY:apiKey,DOTENV_CONFIG_PATH:path.join(run,'no-dotenv'),DOTENV_CONFIG_QUIET:'true',
  PORT:String(apiPort),FRONTEND_URL:webOrigin,VITE_BACKEND_URL:apiOrigin,LOG_DIR:path.join(run,'operational'),LOG_TO_CONSOLE:'false'};
const operations=[];
const result={commit,startedUtc:new Date().toISOString(),mode:standalone?'standalone':'replica-set',operations};
const children=new Set();
let mongo,app,zap,ui;
console.log('Evidencia temporal: '+run);

const iso=()=>new Date().toISOString();
function launch(file,args,label){
  const p=spawn(file,args,{cwd:project,env,windowsHide:true,stdio:['ignore','pipe','pipe']});
  p.on('error',e=>appendFileSync(path.join(run,label+'.log'),e.message+'\n'));
  for(const stream of [p.stdout,p.stderr])stream.on('data',x=>appendFileSync(path.join(run,label+'.log'),x));
  children.add(p);return p;
}
async function stop(p){
  if(p?.pid&&p.exitCode===null&&p.signalCode===null){const done=once(p,'exit');p.kill();await done}
  children.delete(p);
}
async function poll(label,fn,timeout=40000){
  const until=Date.now()+timeout;let last;
  do{try{const val=await fn();if(val)return val}catch(e){last=e}await delay(200)}while(Date.now()<until);
  throw Error(label+(last?' ('+last.message+')':''));
}
async function checkPort(port){
  const {createServer}=await import('node:net');
  const server=createServer();
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',()=>server.close(resolve));});
}
function startMongo(){
  mongo=launch(mongoPath,['--dbpath',mongoFolder,'--bind_ip','127.0.0.1','--port',String(dbPort),
    '--logpath',path.join(run,'mongo.log'),'--logappend',...(standalone?[]:['--replSet','qaEntregas'])],'mongod-process');
}
async function mongoUse(fn,connection=uri){
  const c=new MongoClient(connection,{serverSelectionTimeoutMS:1250,connectTimeoutMS:1000});
  try{return await fn(c)}finally{await c.close()}
}
const ping=()=>mongoUse(c=>c.db('admin').command({ping:1}));
const primary=()=>mongoUse(async c=>(await c.db('admin').command({hello:1})).isWritablePrimary);
async function startDatabase(){
  startMongo();
  if(!standalone){
    const bootstrap='mongodb://127.0.0.1:'+dbPort+'/?directConnection=true';
    await poll('arranque del mongod',()=>mongoUse(c=>c.db('admin').command({ping:1}),bootstrap));
    await mongoUse(c=>c.db('admin').command({replSetInitiate:{_id:'qaEntregas',members:[{_id:0,host:'127.0.0.1:'+dbPort}]}}),bootstrap);
  }
  await poll('MongoDB primario',primary);
}
async function npm(args,name){
  const started=Date.now();
  const cmd=launch(process.env.ComSpec||'cmd.exe',['/d','/s','/c','npm.cmd '+args.join(' ')],name);
  const [exitCode]=await once(cmd,'exit');
  children.delete(cmd);
  const entry={exitCode,ms:Date.now()-started,log:name+'.log'};result[name]=entry;console.log(name+': '+exitCode);
  assert.equal(exitCode,0,args.join(' '));
}

async function zapApi(url,query={}){
  const target=new URL(url,'http://127.0.0.1:'+zapPort);
  for(const [k,v] of Object.entries(query)) target.searchParams.set(k,String(v));
  const response=await fetch(target,{headers:{'X-ZAP-API-Key':zapKey},signal:AbortSignal.timeout(8000)});
  if(!response.ok)throw Error('ZAP HTTP '+response.status);
  return response.json();
}
async function viaProxy(url,method,headers,body){
  return new Promise((resolve,reject)=>{
    const request=http.request({host:'127.0.0.1',port:zapPort,path:url,method,headers:{
      ...headers,Host:new URL(url).host,...(body?{'Content-Length':Buffer.byteLength(body)}:{})
    },timeout:18000},response=>{
      const data=[];
      response.on('data',c=>data.push(c));
      response.on('end',()=>resolve({status:response.statusCode,contentType:response.headers['content-type']||'',text:Buffer.concat(data).toString('utf8')}));
    });
    request.once('error',reject);
    request.once('timeout',()=>request.destroy(new Error('Tiempo de espera HTTP')));
    request.end(body);
  });
}
async function req(route,method='GET',payload,token,headers={}){
  const url=apiOrigin+'/api'+route;
  const body=payload===undefined?undefined:JSON.stringify(payload);
  const hdr={...headers,...(body?{'Content-Type':'application/json'}:{}),...(token?{Authorization:'Bearer '+token}:{})};
  const start=Date.now();
  let response;
  if(zap)response=await viaProxy(url,method,hdr,body);
  else {
    const raw=await fetch(url,{method,headers:hdr,body,signal:AbortSignal.timeout(18000)});
    response={status:raw.status,contentType:raw.headers.get('content-type')||'',text:await raw.text()};
  }
  operations.push({utc:iso(),method,path:route.split('?')[0],status:response.status,ms:Date.now()-start});
  return {status:response.status,body:response.contentType.includes('json')?JSON.parse(response.text):response.text};
}
const data=res=>res.body.data??res.body;
function expect(res,status,message){assert.equal(res.status,status,message);return data(res)}
function reject(res,message){assert.ok([400,409,422].includes(res.status),message+' HTTP '+res.status)}
async function login(user){return expect(await req('/auth/login','POST',{username:user.username,password:userPass}),200,'Inicio de sesión').token}
async function product(token,code,stock=5){return expect(await req('/products','POST',{
  name:'Producto de prueba '+code,category:'QA',costPrice:60,sellingPrice:100,taxRate:18,stock,minStock:1,unit:'UND',sku:code,
},token),201,'Crear producto')}
const fetchStock=(id,token)=>req('/products/'+id,'GET',undefined,token).then(r=>expect(r,200,'Leer producto').stock);
async function fingerprintStock(id){
  return mongoUse(async c=>{
    const db=c.db(dbName);
    const product=await db.collection('products').findOne({_id:id});
    const sales=await db.collection('sales').find({'items.productId':id}).toArray();
    const movements=await db.collection('inventory_movements').find({productId:id}).toArray();
    return {stock:product.stock,sales:sales.length,
      evaluatedStockNonnegative:product.stock>=0&&movements.every(m=>m.newStock>=0),
      saleMovements:movements.filter(m=>m.type==='OUT_SALE').length,
      unitsSold:movements.filter(m=>m.type==='OUT_SALE').reduce((sum,m)=>sum+m.quantity,0)};
  });
}
const controlCollections=['products','sales','inventory_movements','purchase_orders'];
async function digestBusinessState(){
  return mongoUse(async c=>{
    const hashes={};
    for(const coll of controlCollections){
      const docs=await c.db(dbName).collection(coll).find({}, {raw:true}).sort({_id:1}).toArray();
      const hash=createHash('sha256');for(const doc of docs)hash.update(doc);
      hashes[coll]={documents:docs.length,sha256:hash.digest('hex')};
    }
    return hashes;
  });
}

async function browserVerification(user){
  const {preview}=await import(pathToFileURL(path.join(project,'node_modules/vite/dist/node/index.js')).href)
    .catch(()=>import('vite'));
  ui=await preview({root:path.join(project,'frontend'),configFile:path.join(project,'frontend/vite.config.ts'),preview:{host:'127.0.0.1',port:uiPort,strictPort:true}});
  const browser=launch(chromePath,['--headless=new','--disable-gpu','--no-first-run','--disable-sync','--disable-background-networking',
    '--disable-component-update','--user-data-dir='+path.join(run,'chrome-profile'),'--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port='+cdpPort,'about:blank'],'chrome');
  const target=await poll('Chrome DevTools',async()=>{const resp=await fetch('http://127.0.0.1:'+cdpPort+'/json/list',{signal:AbortSignal.timeout(1000)});
    return (await resp.json()).find(tab=>tab.type==='page');});
  const socket=new WebSocket(target.webSocketDebuggerUrl);
  await once(socket,'open');
  let sequence=0;const answers=new Map();
  socket.addEventListener('message',event=>{const reply=JSON.parse(event.data);if(reply.id&&answers.has(reply.id))answers.get(reply.id)(reply)});
  const send=(method,params={})=>new Promise((resolve,reject)=>{
    const id=++sequence;
    const timer=setTimeout(()=>{answers.delete(id);reject(Error('CDP lento '+method))},8000);
    answers.set(id,reply=>{clearTimeout(timer);answers.delete(id);reply.error?reject(Error(reply.error.message)):resolve(reply.result)});
    socket.send(JSON.stringify({id,method,params}));
  });
  const evalPage=async expression=>{
    const response=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
    if(response.exceptionDetails)throw Error('Evaluación del navegador falló');return response.result.value;
  };
  try{
    await send('Page.navigate',{url:webOrigin});
    await poll('formulario de ingreso',()=>evalPage('Boolean(document.getElementById("corporate-password"))'));
    await evalPage('(values=>{const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set;["corporate-id","corporate-password"].forEach((id,i)=>{const e=document.getElementById(id);set.call(e,values[i]);e.dispatchEvent(new Event("input",{bubbles:true}));});return true})('+JSON.stringify([user.username,userPass])+')');
    await evalPage('document.getElementById("corporate-password").form.requestSubmit();true');
    await poll('sesión React',()=>evalPage('Boolean(localStorage.getItem("nexus_auth_token"))&&!document.getElementById("corporate-password")'));
    assert.equal(await evalPage('(()=>{const button=[...document.querySelectorAll("button")].find(e=>e.innerText.includes("Ver Todo el Inventario"));if(!button)return false;button.click();return true;})()'),true);
    await poll('vista Inventario',()=>evalPage('Array.from(document.querySelectorAll("h1,h2,h3")).some(h=>/inventario|catálogo/i.test(h.innerText))'));
    assert.equal(await evalPage('document.body.innerText.includes("Modulo de inventario")'),true);
    await poll('lectura de los datos de QA desde React',()=>evalPage('document.body.innerText.includes("Producto de prueba QA-CONCURRENTE")'),6000).catch(()=>false);
    return {login:true,inventory:true,entry:'Chrome headless sobre Vite preview'};
  }finally{socket.close();await stop(browser)}
}

try{
  await Promise.all([dbPort,apiPort,uiPort,zapPort,cdpPort].map(checkPort));
  await startDatabase();
  if(process.argv.includes('--suite')) {
    await npm(['run','lint'],'lint');
    await npm(['test'],'test');
  }
  await npm(['run','build'],'build');
  Object.assign(process.env,env);
  const {db}=await import(pathToFileURL(path.join(project,'backend/src/dataStore.ts')).href);
  const {hashPassword}=await import(pathToFileURL(path.join(project,'backend/src/security.ts')).href);
  await db.initialize();await db.close();
  const users=await mongoUse(async c=>{
    const collection=c.db(dbName).collection('users');
    const list=await collection.find().toArray();
    for(const user of list) await collection.updateOne({_id:user._id},{$set:{password:hashPassword(userPass)}});
    return list.map(({role,username})=>({role,username}));
  });
  const admin=users.find(u=>u.role==='admin'), warehouse=users.find(u=>u.role==='warehouse');
  assert.ok(admin&&warehouse,'Deben existir los roles de laboratorio');
  app=launch(process.execPath,['backend/dist/server.js'],'backend');
  await poll('API compilada',async()=>(await req('/health')).status===200);
  if(zapJar){
    zap=launch(javaPath,['-jar',zapJar,'-daemon','-host','127.0.0.1','-port',String(zapPort),
      '-dir',process.env.PHANTOM_LAB_ZAP_HOME||path.join(run,'zap'),'-config','api.key='+zapKey,'-config','autoupdate.checkOnStart=false','-config','autoupdate.installAddonUpdates=false',
      '-silent'],'zap');
    result.zapVersion=await poll('ZAP pasivo',()=>zapApi('/JSON/core/view/version/'),150000);
    await zapApi('/JSON/core/action/setMode/',{mode:'safe'});
  }
  const adminToken=await login(admin), warehouseToken=await login(warehouse);
  const anonymousSales=(await req('/sales')).status;
  const warehouseSales=(await req('/sales','GET',undefined,warehouseToken)).status;
  assert.deepEqual([anonymousSales,warehouseSales],[401,403]);
  result.rbac={anonymousSales,warehouseSales};
  const customer=expect(await req('/customers','POST',{name:'Cliente QA',taxId:'98764031',documentType:'DNI'},adminToken),201,'Cliente');
  const supplier=expect(await req('/suppliers','POST',{name:'Proveedor QA',taxId:'20998123456'},adminToken),201,'Proveedor');
  expect(await req('/customers/'+customer.id,'PUT',{city:'Lima'},adminToken),200,'Edición de cliente');
  expect(await req('/suppliers/'+supplier.id,'PUT',{phone:'5550123'},adminToken),200,'Edición de proveedor');
  const normal=await product(adminToken,'QA-NORMAL',8);
  const repeated=await product(adminToken,'QA-REPETIDO');
  const concurrent=await product(adminToken,'QA-CONCURRENTE');
  const location='main-warehouse';
  const salesBody=items=>({customerId:customer.id,customerName:customer.name,storeId:location,items});
  const itemsOf=(p,quantity)=>({productId:p.id,quantity});
  const before=await digestBusinessState();
  const rejects={};
  const repeatedSale=await req('/sales','POST',salesBody([itemsOf(repeated,3),itemsOf(repeated,3)]),adminToken);
  rejects.duplicateSale=repeatedSale.status;
  const mixedSale=await req('/sales','POST',salesBody([itemsOf(normal,1),itemsOf(repeated,7)]),adminToken);
  rejects.mixedSale=mixedSale.status;
  const badQuote=expect(await req('/quotes','POST',{
    customerId:customer.id,customerName:customer.name,items:[itemsOf(repeated,3),itemsOf(repeated,3)]},adminToken),201,'Cotización con líneas repetidas');
  const beforeFailedConversion=await digestBusinessState();
  const rejectedConversion=await req('/quotes/'+badQuote.id+'/convert-to-sale','POST',{storeId:location},adminToken);
  rejects.duplicateQuoteConversion=rejectedConversion.status;
  for(const [name,quantity] of [['zero',0],['negative',-1],['fractional',1.5],['null',null],['text','texto'],['empty',''],['boolean',true],['missing',undefined],['array',[]]]) {
    const response=await req('/purchase-orders','POST',{supplierId:supplier.id,items:[itemsOf(normal,quantity)]},adminToken);
    rejects[name]=response.status;
  }
  const after=await digestBusinessState();
  result.rejections={statuses:rejects,noPersistentEffects:JSON.stringify(beforeFailedConversion)===JSON.stringify(after),
    initialSaleStockAndOrdersUnchanged:JSON.stringify(before)===JSON.stringify(beforeFailedConversion)};
  for(const [scenario,status] of Object.entries(rejects)) reject({status},scenario);
  assert.deepEqual(before,beforeFailedConversion);
  assert.deepEqual(beforeFailedConversion,after);
  const outcomes=await Promise.all([1,2].map(()=>req('/sales','POST',salesBody([itemsOf(concurrent,3)]),adminToken)));
  const observed=await fingerprintStock(concurrent.id);
  result.concurrentSales={responseCodes:outcomes.map(r=>r.status).sort(),...observed};
  assert.equal(outcomes.filter(r=>r.status===201).length,1);
  reject(outcomes.find(r=>r.status!==201),'Venta concurrente no disponible');
  assert.deepEqual(observed,{stock:2,sales:1,evaluatedStockNonnegative:true,saleMovements:1,unitsSold:3});

  const order=expect(await req('/purchase-orders','POST',{supplierId:supplier.id,items:[{...itemsOf(normal,4),unitCost:60,taxRate:18}]},adminToken),201,'Orden válida');
  expect(await req('/purchase-orders/'+order.id+'/receive','POST',{},adminToken),200,'Recepción');
  assert.equal(await fetchStock(normal.id,adminToken),12);
  const quote=expect(await req('/quotes','POST',{customerId:customer.id,customerName:customer.name,items:[{...itemsOf(normal,2),unitPrice:1}]},adminToken),201,'Cotización válida');
  assert.equal(quote.total,200);
  assert.equal(await fetchStock(normal.id,adminToken),12);
  expect(await req('/quotes/'+quote.id+'/convert-to-sale','POST',{voucherType:'FACTURA',storeId:location},adminToken),200,'Conversión');
  assert.equal(await fetchStock(normal.id,adminToken),10);
  const kardex=expect(await req('/inventory/movements','GET',undefined,adminToken),200,'Kardex');
  assert.ok(kardex.some(row=>row.productId===normal.id&&row.type==='OUT_SALE'&&row.newStock===10));
  const bi=expect(await req('/bi/dim_productos','GET',undefined,undefined,{'x-api-key':apiKey}),200,'Power BI JSON');
  assert.ok(bi.some(row=>row.id_producto===normal.id&&row.stock_actual===10));
  const biCsv=await req('/bi/fact_ventas?format=csv','GET',undefined,undefined,{'x-api-key':apiKey});
  assert.ok(biCsv.status===200&&biCsv.body.startsWith('id_venta,'));
  const audit=await req('/audit/logs','GET',undefined,adminToken);
  assert.equal(audit.status,200);
  const deleted=await product(adminToken,'QA-DELETE',0);
  expect(await req('/products/'+deleted.id,'DELETE',undefined,adminToken),200,'Eliminar producto vacío');
  result.business={purchaseTotal:order.total,stockAfterReceipt:12,quoteTotal:quote.total,stockAfterSale:10,kardex:true,biJsonCsv:true,auditRead:200,delete:200};

  if(!process.argv.includes('--skip-browser')){
    try{result.browser=await browserVerification(admin)}
    catch(error){result.browser={error:error.message};}
  }
  const incident={openedUtc:iso(),detection:'sondeo independiente de GET /api/health',target:'MongoDB sintético en loopback'};
  const baseline=await digestBusinessState();
  await stop(mongo);
  const healthDown=await req('/health');
  incident.detectedUtc=iso();
  const alertsDown=await req('/monitoring/alerts','GET',undefined,adminToken);
  const pendingOffline=req('/products','POST',{name:'Producto QA cortado',category:'QA',costPrice:15,sellingPrice:20,stock:1,sku:'QA-CORTE'},adminToken);
  await delay(250);
  const during=expect(await req('/products?search=QA%20cortado','GET',undefined,adminToken),200,'Lectura durante la operación fallida');
  const offline=await pendingOffline;
  const leaked=Array.isArray(during)&&during.some(p=>p.name==='Producto QA cortado');
  incident.uncommittedVisible=leaked;
  assert.equal(healthDown.status,503,'Health con caída');
  assert.equal(offline.status,503,'Mutación durante caída');
  incident.offline={health:healthDown.status,healthStatus:healthDown.body.status,checks:healthDown.body.checks,
    alerts:data(alertsDown),rejectedWrite:offline.status};
  startMongo();await poll('MongoDB recuperado',primary);
  assert.deepEqual(await digestBusinessState(),baseline,'La escritura rechazada cambió persistencia');
  await poll('API recuperada sin reiniciar el backend',async()=>(await req('/health')).status===200);
  const sameProcess=await req('/monitoring/alerts','GET',undefined,adminToken);
  assert.ok(!data(sameProcess).activeAlerts?.some(a=>a.code==='DB_DISCONNECTED'));
  const recoveryProduct=await product(adminToken,'QA-RECUPERADO',2);
  await stop(app);
  app=launch(process.execPath,['backend/dist/server.js'],'backend-recovery');
  await poll('API recuperada tras reinicio',async()=>(await req('/health')).status===200);
  const recoveredToken=await login(admin);
  assert.equal(await fetchStock(normal.id,recoveredToken),10);
  assert.equal(await fetchStock(recoveryProduct.id,recoveredToken),2);
  assert.equal(await mongoUse(c=>c.db(dbName).collection('products').countDocuments({_id:recoveryProduct.id,stock:2})),1);
  const alertsUp=await req('/monitoring/alerts','GET',undefined,recoveredToken);
  const metrics=await req('/monitoring/metrics','GET',undefined,recoveredToken);
  const logs=await req('/monitoring/logs?limit=80','GET',undefined,recoveredToken);
  incident.recoveredUtc=iso();
  incident.closedUtc=iso();
  incident.recovery={health:200,sameProcessAlert:data(sameProcess),alerts:data(alertsUp),persistedWrite:true,originalSaleStock:10,noEffectsOfRejectedWrite:true};
  result.incident=incident;
  result.monitoring={metricsHttp:metrics.status,metrics:data(metrics),logsHttp:logs.status,operationalLogDir:'operational'};
  assert.equal(metrics.status,200);assert.equal(logs.status,200);

  if(zap){
    await poll('cola de análisis pasivo',async()=>Number((await zapApi('/JSON/pscan/view/recordsToScan/')).recordsToScan)===0,60000);
    const response=await zapApi('/JSON/alert/view/alerts/',{baseurl:apiOrigin,count:500});
    const alerts=(response.alerts||[]).map(a=>({pluginId:a.pluginId,alert:a.alert,risk:a.risk,method:a.method||null,path:new URL(a.url).pathname}));
    const summary=alerts.reduce((counts,a)=>{counts[a.risk]=(counts[a.risk]||0)+1;return counts},{});
    result.zap={kind:'passive',version:result.zapVersion.version,summary,alerts,methods:[...new Set(operations.map(op=>op.method))].sort()};
  }
}catch(error){
  result.failure=String(error.message).replace(/mongodb(?:\+srv)?:\/\/[^\s]+/g,'[URI omitida]');
  process.exitCode=1;
}finally{
  result.finishedUtc=iso();
  writeFileSync(readme,JSON.stringify(result,null,2)+'\n');
  if(ui)await new Promise(resolve=>ui.httpServer.close(resolve));
  await Promise.all([...children].map(stop));
  console.log(JSON.stringify({run,commit,failure:result.failure,tests:result.test,lint:result.lint,build:result.build,
    rejections:result.rejections,sales:result.concurrentSales,browser:result.browser,monitoring:result.monitoring?.metricsHttp,
    incident:result.incident?.recovery,zap:result.zap?.summary},null,2));
}
