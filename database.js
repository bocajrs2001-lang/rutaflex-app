const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

function normalizarEmail(email){
  let e = String(email||'').trim().toLowerCase();
  const partes = e.split('@');
  if(partes.length !== 2) return e;
  let [usuario, dominio] = partes;
  if(dominio === 'gmail.com' || dominio === 'googlemail.com'){
    dominio = 'gmail.com';
    usuario = usuario.split('+')[0].replace(/\./g,'');
  } else {
    usuario = usuario.split('+')[0];
  }
  return `${usuario}@${dominio}`;
}

const userSchema = new mongoose.Schema({
  nombre: { type: String, required: true },
  email: { type: String, required: true, unique: true },
  emailLimpio: { type: String, index: true },
  fingerprint: { type: String, index: true },
  yaUsoTrial: { type: Boolean, default: false },
  fecha_registro: { type: Date, default: Date.now },
  cuenta_activa: { type: Number, default: 1 },
  fecha_vencimiento: { type: Date, default: null },
  codigoReferido: { type: String, unique: true, sparse: true },
  referidoPor: { type: String, default: null },
  descuentoReferido: { type: Number, default: 0 },
  referidosQuePagaron: { type: Number, default: 0 },
  premioReferidoEntregado: { type: Boolean, default: false }
});

const trialUsadoSchema = new mongoose.Schema({
  emailLimpio: { type: String, index: true },
  fingerprint: { type: String, index: true },
  userId: { type: String },
  fecha: { type: Date, default: Date.now }
});
const TrialUsado = mongoose.models.TrialUsado || mongoose.model('TrialUsado', trialUsadoSchema);
const User = mongoose.model('User', userSchema);

const destinoSchema = new mongoose.Schema({
  userId: { type: String, required: true },
  direccion: { type: String, required: true },
  distancia: { type: String, default: '0.0' },
  tiempo: { type: Number, default: 0 },
  completado: { type: Boolean, default: false },
  fecha_creacion: { type: Date, default: Date.now }
});
const Destino = mongoose.model('Destino', destinoSchema);

function generarCodigoReferido(nombre, email) {
  const base = (nombre || email || 'USER').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6) || 'USER';
  const num = Math.floor(1000 + Math.random() * 9000);
  return base + num;
}
async function generarCodigoUnico(nombre, email) {
  for (let i = 0; i < 10; i++) {
    const codigo = generarCodigoReferido(nombre, email);
    const existe = await User.findOne({ codigoReferido: codigo });
    if (!existe) return codigo;
  }
  return (nombre || 'USER').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4) + Date.now().toString().slice(-4);
}
async function asegurarCodigoReferido(user) {
  if (!user) return user;
  if (!user.codigoReferido) {
    user.codigoReferido = await generarCodigoUnico(user.nombre, user.email);
    await user.save().catch(()=>{});
  }
  return user;
}
async function yaUsoTrialAntes(emailLimpio, fingerprint){
  if(!emailLimpio && !fingerprint) return false;
  const cond = [];
  if(emailLimpio) cond.push({ emailLimpio });
  if(fingerprint) cond.push({ fingerprint });
  const enTrial = await TrialUsado.findOne({ $or: cond });
  if(enTrial) return true;
  const enUser = await User.findOne({ $or: cond, yaUsoTrial: true });
  if(enUser) return true;
  const mismoEmail = await User.findOne({ emailLimpio });
  if(mismoEmail) return true;
  return false;
}
async function registrarUsuario(nombre, email, password, codigoReferidoInvitacion = null, opciones = {}) {
  const emailLimpio = normalizarEmail(email);
  const fingerprint = opciones.fingerprint || null;
  const existe = await User.findOne({ $or: [{ email }, { email: emailLimpio }, { emailLimpio }] });
  if (existe) throw new Error('Email ya registrado');
  let yaTuvo = opciones.yaTuvoTrial;
  if (yaTuvo === undefined) {
    yaTuvo = await yaUsoTrialAntes(emailLimpio, fingerprint);
  }
  const passHash = await bcrypt.hash(password, 10);
  let fechaVenc;
  if (yaTuvo) {
    fechaVenc = new Date();
  } else {
    fechaVenc = new Date();
    fechaVenc.setDate(fechaVenc.getDate() + 7);
  }
  const miCodigo = await generarCodigoUnico(nombre, email);
  let referidoPor = null;
  if (codigoReferidoInvitacion) {
    const limpio = String(codigoReferidoInvitacion).trim().toUpperCase();
    if (limpio && limpio !== miCodigo) {
      const invitador = await User.findOne({ codigoReferido: limpio });
      if (invitador) referidoPor = limpio;
    }
  }
  const u = new User({ 
    nombre, email: emailLimpio, emailLimpio, fingerprint, yaUsoTrial: true,
    password: passHash, cuenta_activa: 1, fecha_vencimiento: fechaVenc,
    codigoReferido: miCodigo, referidoPor, descuentoReferido: 0, referidosQuePagaron: 0, premioReferidoEntregado: false
  });
  await u.save();
  if (!yaTuvo) {
    try { await TrialUsado.create({ emailLimpio, fingerprint, userId: u._id.toString() }); } catch(e){}
  }
  return { 
    id: u._id, nombre: u.nombre, email: u.email, fecha_vencimiento: u.fecha_vencimiento,
    codigoReferido: u.codigoReferido, descuentoReferido: 0, referidosQuePagaron: 0, referidoPor: u.referidoPor,
    trialGratis: !yaTuvo
  };
}
async function loginUsuario(email, password) {
  const emailLimpio = normalizarEmail(email);
  const user = await User.findOne({ $or: [{ email }, { email: emailLimpio }, { emailLimpio }] });
  if (!user) throw new Error('Email o contraseña incorrectos');
  if (user.cuenta_activa === 0) throw new Error('Tu cuenta fue cancelada. Contactá soporte.');
  const ok = await bcrypt.compare(password, user.password);
  if (!ok) throw new Error('Email o contraseña incorrectos');
  if (!user.emailLimpio) { user.emailLimpio = emailLimpio; user.email = emailLimpio; await user.save().catch(()=>{}); }
  await asegurarCodigoReferido(user);
  return { 
    id: user._id, nombre: user.nombre, email: user.email, fecha_vencimiento: user.fecha_vencimiento,
    codigoReferido: user.codigoReferido, descuentoReferido: user.descuentoReferido || 0,
    referidosQuePagaron: user.referidosQuePagaron || 0, referidoPor: user.referidoPor || null
  };
}
async function actualizarVencimiento(userId, diasExtra) {
  const user = await User.findById(userId);
  if (!user) throw new Error('Usuario no encontrado');
  let nuevaFecha = user.fecha_vencimiento && user.fecha_vencimiento > new Date() ? new Date(user.fecha_vencimiento) : new Date();
  nuevaFecha.setDate(nuevaFecha.getDate() + diasExtra);
  user.fecha_vencimiento = nuevaFecha;
  user.cuenta_activa = 1;
  await user.save();
  return { fecha_vencimiento: user.fecha_vencimiento };
}
async function buscarUsuarioPorEmail(email) { 
  const emailLimpio = normalizarEmail(email);
  return await User.findOne({ $or: [{ email }, { email: emailLimpio }, { emailLimpio }] }); 
}
async function buscarUsuarioPorCodigoReferido(codigo) {
  if (!codigo) return null;
  const user = await User.findOne({ codigoReferido: String(codigo).trim().toUpperCase() });
  if (!user) return null;
  return { id: user._id, nombre: user.nombre, email: user.email, codigoReferido: user.codigoReferido, descuentoReferido: user.descuentoReferido || 0 };
}
async function obtenerReferidoPor(userId) {
  const user = await User.findById(userId);
  if (!user) return null;
  return user.referidoPor || null;
}
async function contarReferidosTotales() {
  return await User.countDocuments({ premioReferidoEntregado: true });
}
async function obtenerDatosReferido(userId) {
  const user = await User.findById(userId);
  if (!user) return null;
  await asegurarCodigoReferido(user);
  return {
    codigoReferido: user.codigoReferido,
    descuentoReferido: user.descuentoReferido || 0,
    referidosQuePagaron: user.referidosQuePagaron || 0,
    premioReferidoEntregado: !!user.premioReferidoEntregado,
    referidoPor: user.referidoPor || null
  };
}
async function sumarDescuentoReferido(invitadorId, porcentaje, tope, pagadorId) {
  const invitador = await User.findById(invitadorId);
  if (!invitador) throw new Error('Invitador no encontrado');
  const pagador = pagadorId ? await User.findById(pagadorId) : null;
  if (pagador && pagador.premioReferidoEntregado) {
    return { ok: false, motivo: 'ya premiado', descuentoReferido: invitador.descuentoReferido || 0 };
  }
  const actual = invitador.descuentoReferido || 0;
  const nuevo = Math.min(tope, actual + (porcentaje || 5));
  const realmenteSumado = nuevo - actual;
  if (realmenteSumado > 0) {
    invitador.descuentoReferido = nuevo;
    invitador.referidosQuePagaron = (invitador.referidosQuePagaron || 0) + 1;
    await invitador.save();
  }
  if (pagador) {
    pagador.premioReferidoEntregado = true;
    await pagador.save();
  }
  return { ok: true, descuentoReferido: nuevo, sumado: realmenteSumado, referidosQuePagaron: invitador.referidosQuePagaron };
}
async function actualizarContrasena(email, nuevaPassword) {
  const user = await buscarUsuarioPorEmail(email);
  if (!user) throw new Error('Usuario no encontrado');
  user.password = await bcrypt.hash(nuevaPassword, 10);
  await user.save();
  return { mensaje: 'Contraseña actualizada' };
}
async function cancelarSuscripcionUsuario(userId) {
  const user = await User.findById(userId);
  if (!user) throw new Error('Usuario no encontrado');
  user.cuenta_activa = 0;
  await user.save();
  return { mensaje: 'Suscripción cancelada' };
}
async function obtenerDestinosDeUsuario(userId) { return await Destino.find({ userId: userId.toString() }).sort({ fecha_creacion: 1 }); }
async function agregarDestino(userId, direccion) { const d = new Destino({ userId: userId.toString(), direccion }); await d.save(); return d; }
async function borrarDestino(id, userId) { await Destino.deleteOne({ _id: id, userId: userId.toString() }); }
async function borrarDestinosDeUsuario(userId) { await Destino.deleteMany({ userId: userId.toString() }); }

module.exports = {
  registrarUsuario, loginUsuario, buscarUsuarioPorEmail, actualizarContrasena, 
  cancelarSuscripcionUsuario, obtenerDestinosDeUsuario, agregarDestino, 
  borrarDestino, borrarDestinosDeUsuario, actualizarVencimiento,
  buscarUsuarioPorCodigoReferido, obtenerReferidoPor, contarReferidosTotales,
  sumarDescuentoReferido, obtenerDatosReferido, normalizarEmail, yaUsoTrialAntes
};
