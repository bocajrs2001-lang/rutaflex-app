require('dotenv').config();
const express = require('express');
const cors = require('cors');
const session = require('express-session');
const path = require('path');
const mongoose = require('mongoose');
const crypto = require('crypto');
const { Resend } = require('resend');
const { MercadoPagoConfig, Preference, Payment } = require('mercadopago');

const {
  registrarUsuario, loginUsuario, obtenerDestinosDeUsuario, agregarDestino,
  borrarDestino, borrarDestinosDeUsuario, actualizarContrasena,
  buscarUsuarioPorEmail, cancelarSuscripcionUsuario, actualizarVencimiento,
  buscarUsuarioPorCodigoReferido, obtenerReferidoPor, contarReferidosTotales,
  sumarDescuentoReferido, obtenerDatosReferido
} = require('./database');

const app = express();
const PORT = process.env.PORT || 3000;
app.set('trust proxy', 1);

const mpClient = new MercadoPagoConfig({ accessToken: process.env.MP_ACCESS_TOKEN });
const resend = new Resend(process.env.RESEND_API_KEY);
const codigosVerificacion = new Map();

mongoose.connect(process.env.MONGODB_URI)
  .then(() => console.log('✅ Conectado a MongoDB Atlas'))
  .catch(err => console.error('❌ Error MongoDB:', err));

app.use(cors({
  origin: ['http://127.0.0.1:5500','http://localhost:5500','http://localhost:3000','https://rutaflex-app.onrender.com'],
  credentials: true
}));
app.use(express.json());

app.get('/manifest.json', (req,res)=>{
  res.setHeader('Content-Type','application/manifest+json');
  res.setHeader('Cache-Control','no-cache');
  res.sendFile(path.join(__dirname,'public','manifest.json'));
});
app.get('/service-worker.js', (req,res)=>{
  res.setHeader('Content-Type','application/javascript');
  res.setHeader('Cache-Control','no-cache');
  res.setHeader('Service-Worker-Allowed','/');
  res.sendFile(path.join(__dirname,'public','service-worker.js'));
});
app.get('/sw.js', (req,res)=>res.redirect('/service-worker.js'));

// Solo archivos públicos. Nunca backend.js, database.js ni .env
app.get('/app.js', (req,res)=>res.sendFile(path.join(__dirname,'app.js')));
app.get('/style.css', (req,res)=>res.sendFile(path.join(__dirname,'style.css')));
app.use(express.static(path.join(__dirname,'public')));

app.use(session({
  secret: process.env.SESSION_SECRET || 'rutaflex_secret_super_seguro_2026',
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge: 7*24*60*60*1000,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production'
  }
}));

function usuarioLogueado(req,res,next){
  if(req.session?.userId) return next();
  res.status(401).json({ error:'Debes iniciar sesión' });
}
function suscripcionVigente(req,res,next){
  const user = req.session.user;
  if(!user?.fecha_vencimiento || new Date(user.fecha_vencimiento) < new Date()){
    return res.status(403).json({ error:'Suscripción vencida. Renová tu plan.', vencido:true });
  }
  next();
}
function normalizarEmailBackend(email){
  let e = String(email||'').trim().toLowerCase();
  const partes = e.split('@');
  if(partes.length !== 2) return e;
  let [usuario,dominio] = partes;
  if(dominio === 'gmail.com' || dominio === 'googlemail.com'){
    dominio = 'gmail.com';
    usuario = usuario.split('+')[0].replace(/\./g,'');
  } else usuario = usuario.split('+')[0];
  return `${usuario}@${dominio}`;
}

const TOPE_DESCUENTO_REFERIDO = 30;
const TOPE_REFERIDOS_SISTEMA = 500;
const PORCENTAJE_POR_REFERIDO = 5;

async function aplicarRecompensaReferido(userIdPagador){
  try{
    if(!userIdPagador) return { ok:false };
    const referidoPor = await obtenerReferidoPor(userIdPagador);
    if(!referidoPor) return { ok:false };
    const datos = await obtenerDatosReferido(userIdPagador).catch(()=>null);
    if(datos?.premioReferidoEntregado) return { ok:false };
    if(await contarReferidosTotales() >= TOPE_REFERIDOS_SISTEMA) return { ok:false };
    const invitador = await buscarUsuarioPorCodigoReferido(referidoPor);
    if(!invitador || String(invitador.id) === String(userIdPagador)) return { ok:false };
    return { ok:true, ...(await sumarDescuentoReferido(invitador.id, PORCENTAJE_POR_REFERIDO, TOPE_DESCUENTO_REFERIDO, userIdPagador)) };
  }catch(e){ console.error('Error referido:',e.message); return { ok:false }; }
}

function normalizarDireccionBackend(d){
  let s=(d||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[.,#\-]/g,' ').replace(/\s+/g,' ').trim();
  s=s.replace(/^(palermo|belgrano|nunez|caballito|recoleta|la boca|centro|san telmo|villa crespo|almagro|flores|barracas|san nicolas|retiro)\s+/,'');
  s=s.replace(/\s+(av|avenida)$/,'').replace(/\b(av|avenida|avda)\b/g,'av').replace(/\bcalle\b/g,'');
  return s.replace(/\s+/g,' ').trim();
}
function claveDuplicadoBackend(d){
  const n=normalizarDireccionBackend(d);
  const m=n.match(/([a-z\s]+?)\s+(\d{1,5})/);
  return m ? m[1].trim()+' '+m[2] : n;
}
function corregirDireccionBackend(dir){
  let d=(dir||'').trim();
  d=d.replace(/^(Palermo|Belgrano|Núñez|Nunez|La Boca|Centro|Recoleta|Caballito)\s+(?=(Av\.?|Avenida|Calle)?\s*[A-Za-zÁÉÍÓÚÑ])/i,'');
  d=d.replace(/\s+(Av|Av\.|Avenida)$/i,'').replace(/\s{2,}/g,' ').replace(/,\s*,/g,',').trim();
  return d;
}
function limpiarListaBackend(lista){
  const vistos=new Set(),out=[];
  (lista||[]).forEach(raw=>{
    const dir=corregirDireccionBackend(typeof raw==='string'?raw:(raw.direccion||raw.texto||''));
    if(dir.length<4) return;
    const k=claveDuplicadoBackend(dir);
    if(!vistos.has(k)){ vistos.add(k); out.push(dir); }
  });
  return out;
}

const erroresRecibidos=[];
const ultimoAvisoEnviado={};
const ADMIN_EMAIL=process.env.ADMIN_EMAIL||'rutaflex.soporte@gmail.com';

app.post('/api/report-error',(req,res)=>{
  const {tipo,detalle,cantidad,usuarios}=req.body||{};
  if(!tipo||!detalle) return res.json({ok:true});
  const ahora=Date.now();
  erroresRecibidos.push({tipo,detalle:String(detalle).slice(0,300),usuarios:usuarios||[],fecha:ahora,cantidad:cantidad||1});
  while(erroresRecibidos.length>200) erroresRecibidos.shift();
  const recientes=erroresRecibidos.filter(e=>e.tipo===tipo&&ahora-e.fecha<600000);
  const total=recientes.reduce((a,e)=>a+(e.cantidad||1),0);
  if(total>=3&&(!ultimoAvisoEnviado[tipo]||ahora-ultimoAvisoEnviado[tipo]>900000)){
    ultimoAvisoEnviado[tipo]=ahora;
    console.log(`🚨 RutaFlex ${tipo}: ${detalle} (${total} reportes)`);
    if(process.env.RESEND_API_KEY){
      resend.emails.send({
        from:'RUTAFLEX ALERTA <onboarding@resend.dev>',
        to:ADMIN_EMAIL,
        subject:`🚨 RutaFlex: ${tipo}`,
        html:`<p><b>${tipo}</b></p><p>${detalle}</p><p>${total} reportes</p>`
      }).catch(()=>{});
    }
  }
  res.json({ok:true});
});
app.get('/api/errores',(req,res)=>{
  if(!process.env.ADMIN_KEY || req.query.key!==process.env.ADMIN_KEY) return res.status(401).json({error:'No autorizado'});
  res.json({ok:true,total:erroresRecibidos.length,errores:erroresRecibidos.slice(-50)});
});

app.post('/api/crear-preferencia-pago',usuarioLogueado,async(req,res)=>{
  try{
    const mensual=req.body.plan==='mensual';
    let precio=mensual?14990:4990;
    let titulo=mensual?'RUTAFLEX - Plan Mensual':'RUTAFLEX - Plan Semanal';
    const datos=await obtenerDatosReferido(req.session.userId).catch(()=>null);
    const descuento=Math.min(datos?.descuentoReferido||0,30);
    if(descuento>0){ precio=Math.round(precio*(1-descuento/100)); titulo+=` (-${descuento}% referidos)`; }
    const result=await new Preference(mpClient).create({body:{
      items:[{id:`rutaflex_${req.body.plan}_${req.session.userId}`,title:titulo,quantity:1,currency_id:'ARS',unit_price:precio}],
      payer:{email:req.session.user.email,name:req.session.nombre},
      back_urls:{success:'https://rutaflex-app.onrender.com/',failure:'https://rutaflex-app.onrender.com/',pending:'https://rutaflex-app.onrender.com/'},
      auto_return:'approved',
      notification_url:'https://rutaflex-app.onrender.com/api/webhook-mp',
      external_reference:String(req.session.userId)
    }});
    res.json({ok:true,init_point:result.init_point,descuentoAplicado:descuento,precioFinal:precio});
  }catch(e){ console.error(e); res.status(500).json({error:'Error al generar link de pago'}); }
});
app.post('/api/verificar-pago-directo',usuarioLogueado,async(req,res)=>{
  try{
    const userId=String(req.session.userId);
    const payments=await new Payment(mpClient).search({options:{external_reference:userId,sort:'date_created',criteria:'desc',limit:5}});
    const pago=(payments.results||[]).find(p=>p.status==='approved');
    if(!pago) return res.json({ok:false,activado:false});
    const dias=(pago.additional_info?.items?.[0]?.title||'').includes('Mensual')?30:7;
    const r=await actualizarVencimiento(userId,dias);
    await aplicarRecompensaReferido(userId);
    req.session.user.fecha_vencimiento=r.fecha_vencimiento;
    res.json({ok:true,activado:true,dias});
  }catch(e){ res.status(500).json({ok:false,activado:false,error:e.message}); }
});
app.post('/api/webhook-mp',async(req,res)=>{
  try{
    const {type,data}=req.body||{};
    if((type==='payment'||type==='pay')&&data?.id){
      const pago=await new Payment(mpClient).get({id:data.id});
      if(pago.status==='approved'&&pago.external_reference){
        const dias=(pago.additional_info?.items?.[0]?.title||'').includes('Mensual')?30:7;
        await actualizarVencimiento(pago.external_reference,dias);
        await aplicarRecompensaReferido(pago.external_reference);
      }
    }
  }catch(e){ console.error('Webhook MP:',e.message); }
  res.status(200).send('OK');
});

app.post('/api/enviar-codigo-recuperacion',async(req,res)=>{
  try{
    const email=normalizarEmailBackend(req.body.email);
    if(!email.includes('@')) return res.status(400).json({error:'Ingresá tu email'});
    const usuario=await buscarUsuarioPorEmail(email);
    if(!usuario) return res.status(404).json({error:'No existe cuenta con ese email'});
    const codigo=Math.floor(100000+Math.random()*900000).toString();
    codigosVerificacion.set(email,{codigo,expira:Date.now()+600000});
    await resend.emails.send({
      from:'RUTAFLEX <onboarding@resend.dev>',to:email,
      subject:'🔐 Tu código de recuperación',
      html:`<div style="font-family:sans-serif;padding:20px"><h2>RUTAFLEX</h2><p>Tu código es:</p><h1>${codigo}</h1><p>Expira en 10 min.</p></div>`
    });
    res.json({ok:true,mensaje:'Código enviado'});
  }catch(e){ res.status(500).json({error:'Error del servidor'}); }
});
app.post('/api/verificar-codigo',(req,res)=>{
  const email=normalizarEmailBackend(req.body.email);
  const datos=codigosVerificacion.get(email);
  if(!datos||datos.codigo!==String(req.body.codigo)||Date.now()>datos.expira){
    return res.status(400).json({error:'Código incorrecto o expirado'});
  }
  codigosVerificacion.delete(email);
  req.session.recuperacionEmail=email;
  req.session.recuperacionExpira=Date.now()+600000;
  res.json({ok:true});
});
app.post('/api/cambiar-contrasena-final',async(req,res)=>{
  const email=normalizarEmailBackend(req.body.email);
  const nuevaPassword=req.body.nuevaPassword||'';
  if(req.session.recuperacionEmail!==email||!req.session.recuperacionExpira||Date.now()>req.session.recuperacionExpira){
    return res.status(403).json({error:'Primero validá el código que te enviamos'});
  }
  if(nuevaPassword.length<8||!/[A-Z]/.test(nuevaPassword)||!/[0-9]/.test(nuevaPassword)||!/[!@#$%^&*]/.test(nuevaPassword)){
    return res.status(400).json({error:'La contraseña no cumple los requisitos'});
  }
  await actualizarContrasena(email,nuevaPassword);
  delete req.session.recuperacionEmail;
  delete req.session.recuperacionExpira;
  res.json({ok:true,mensaje:'Contraseña actualizada'});
});

app.post('/api/registro',async(req,res)=>{
  try{
    const {nombre,email,password,codigoReferido,fingerprint}=req.body||{};
    if(!nombre||!email?.includes('@')) return res.status(400).json({error:'Completá nombre y email'});
    if(!password||password.length<8||!/[A-Z]/.test(password)||!/[0-9]/.test(password)||!/[!@#$%^&*]/.test(password)){
      return res.status(400).json({error:'Contraseña insegura'});
    }
    if(!fingerprint) return res.status(400).json({error:'No pudimos identificar el dispositivo'});
    const emailLimpio=normalizarEmailBackend(email);
    // SIN IP y SIN user-agent: 1 dispositivo = 1 trial
    const fpFinal=crypto.createHash('sha256').update(String(fingerprint)).digest('hex').slice(0,40);
    let codigoValido=null;
    if(codigoReferido){
      const invitador=await buscarUsuarioPorCodigoReferido(String(codigoReferido).trim().toUpperCase()).catch(()=>null);
      if(invitador) codigoValido=String(codigoReferido).trim().toUpperCase();
    }
    const usuario=await registrarUsuario(nombre,emailLimpio,password,codigoValido,{fingerprint:fpFinal});
    req.session.userId=usuario.id;
    req.session.nombre=usuario.nombre;
    req.session.user=usuario;
    res.json({
      ok:true,usuario,trialGratis:usuario.trialGratis,
      mensaje:usuario.trialGratis?'Cuenta creada con 7 días gratis':'Este dispositivo ya usó su prueba gratuita. Elegí un plan para seguir.'
    });
  }catch(err){ res.status(400).json({error:err.message}); }
});
app.post('/api/login',async(req,res)=>{
  try{
    const usuario=await loginUsuario(normalizarEmailBackend(req.body.email),req.body.password);
    req.session.userId=usuario.id;
    req.session.nombre=usuario.nombre;
    req.session.user=usuario;
    res.json({ok:true,usuario});
  }catch(err){ res.status(401).json({error:err.message}); }
});
app.get('/api/yo',async(req,res)=>{
  if(!req.session?.user) return res.json({ok:false});
  const datos=await obtenerDatosReferido(req.session.userId).catch(()=>null);
  const total=await contarReferidosTotales().catch(()=>0);
  res.json({
    ok:true,nombre:req.session.nombre,
    fecha_vencimiento:req.session.user.fecha_vencimiento,
    codigoReferido:datos?.codigoReferido||'',
    descuentoReferido:datos?.descuentoReferido||0,
    referidosQuePagaron:datos?.referidosQuePagaron||0,
    referidosRestantes:Math.max(0,500-total)
  });
});
app.post('/api/logout',(req,res)=>{ req.session.destroy(()=>res.json({ok:true})); });
app.post('/api/cancelar-suscripcion',usuarioLogueado,async(req,res)=>{
  try{ await cancelarSuscripcionUsuario(req.session.userId); res.json({ok:true}); }
  catch{ res.status(500).json({error:'Error al cancelar'}); }
});
app.post('/api/validar-promo',usuarioLogueado,(req,res)=>{
  if(process.env.PROMO_CODE&&req.body.codigo===process.env.PROMO_CODE) return res.json({valido:true,mensaje:'¡Código aplicado!'});
  res.status(400).json({valido:false,mensaje:'Código inválido.'});
});

app.post('/api/destinos',usuarioLogueado,suscripcionVigente,async(req,res)=>{
  try{
    if(!req.body.direccion) return res.status(400).json({error:'Falta dirección'});
    const dir=corregirDireccionBackend(req.body.direccion);
    const existentes=await obtenerDestinosDeUsuario(req.session.userId);
    if((existentes||[]).some(e=>claveDuplicadoBackend(e.direccion)===claveDuplicadoBackend(dir))){
      return res.json({ok:true,duplicado:true});
    }
    res.json(await agregarDestino(req.session.userId,dir));
  }catch{ res.status(500).json({error:'Error al guardar'}); }
});
app.post('/api/destinos/reemplazar',usuarioLogueado,suscripcionVigente,async(req,res)=>{
  try{
    const lista=req.body.direcciones||req.body.destinos||[];
    if(!Array.isArray(lista)||!lista.length) return res.status(400).json({error:'Falta lista de direcciones'});
    const limpias=limpiarListaBackend(lista);
    await borrarDestinosDeUsuario(req.session.userId);
    for(const dir of limpias) await agregarDestino(req.session.userId,dir).catch(()=>{});
    res.json({ok:true,cantidad:limpias.length,direcciones:limpias});
  }catch(e){ console.error(e); res.status(500).json({error:'Error al guardar ruta'}); }
});
app.get('/api/destinos',usuarioLogueado,suscripcionVigente,async(req,res)=>{
  try{
    const lista=await obtenerDestinosDeUsuario(req.session.userId);
    const vistos=new Set(),sinDup=[];
    (lista||[]).forEach(d=>{
      const k=claveDuplicadoBackend(d.direccion||'');
      if(!vistos.has(k)){ vistos.add(k); sinDup.push(d); }
    });
    res.json(sinDup);
  }catch{ res.status(500).json({error:'Error al cargar'}); }
});
app.delete('/api/destinos/:id',usuarioLogueado,suscripcionVigente,async(req,res)=>{
  try{ await borrarDestino(req.params.id,req.session.userId); res.json({ok:true}); }
  catch{ res.status(500).json({error:'Error al eliminar'}); }
});
app.delete('/api/destinos',usuarioLogueado,suscripcionVigente,async(req,res)=>{
  try{ await borrarDestinosDeUsuario(req.session.userId); res.json({ok:true}); }
  catch{ res.status(500).json({error:'Error al eliminar'}); }
});

app.get('/',(req,res)=>res.sendFile(path.join(__dirname,'index.html')));
app.listen(PORT,()=>console.log(`✅ Backend RUTAFLEX corriendo en puerto ${PORT}`));
