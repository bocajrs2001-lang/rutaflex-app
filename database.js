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
  emailLimpio: { type: String, unique: true, sparse: true, index: true },
  password: { type: String, required: true },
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
  emailLimpio: { type: String, unique: true, sparse: true, index: true },
  fingerprint: { type: String, unique: true, sparse: true, index: true },
  userId: { type: String },
  fecha: { type: Date, default: Date.now }
});
const TrialUsado = mongoose.models.TrialUsado || mongoose.model('TrialUsado', trialUsadoSchema);
const User = mongoose.models.User || mongoose.model('User', userSchema);

const destinoSchema = new mongoose.Schema({
  userId: { type: String, required: true, index: true },
  direccion: { type: String, required: true },
  distancia: { type: String, default: '0.0' },
  tiempo: { type: Number, default: 0 },
  completado: { type: Boolean, default: false },
  fecha_creacion: { type: Date, default: Date.now }
});
const Destino = mongoose.models.Destino || mongoose.model('Destino', destinoSchema);

function generarCodigoReferido(nombre, email) {
  const base = (nombre || email || 'USER').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6) || 'USER';
  return base + Math.floor(1000 + Math.random() * 9000);
}
async function generarCodigoUnico(nombre, email) {
  for (let i = 0; i < 10; i++) {
    const codigo = generarCodigoReferido(nombre, email);
    if (!await User.findOne({ codigoReferido: codigo })) return codigo;
  }
  return (nombre || 'USER').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4) + Date.now().toString().slice(-4);
}
async function asegurarCodigoReferido(user) {
  if (user && !user.codigoReferido) {
    user.codigoReferido = await generarCodigoUnico(user.nombre, user.email);
    await user.save().catch(()=>{});
  }
  return user;
}
async function yaUsoTrialAntes(emailLimpio, fingerprint){
  const cond = [];
  if(emailLimpio) cond.push({ emailLimpio });
  if(fingerprint) cond.push({ fingerprint });
  if(!cond.length) return true;
  if(await TrialUsado.findOne({ $or: cond })) return true;
  if(await User.findOne({ $or: cond, yaUsoTrial: true })) return true;
  return false;
}
async function registrarUsuario(nombre, email, password, codigoReferidoInvitacion = null, opciones = {}) {
  const emailLimpio = normalizarEmail(email);
  const fingerprint = opciones.fingerprint || null;
  if (!fingerprint) throw new Error('No pudimos identificar el dispositivo. Intentá de nuevo.');
  const existe = await User.findOne({ $or: [{ email: emailLimpio }, { emailLimpio }] });
  if (existe) throw new Error('Email ya registrado');

  const yaTuvo = await yaUsoTrialAntes(emailLimpio, fingerprint);
  const fechaVenc = new Date();
  if (!yaTuvo) fechaVenc.setDate(fechaVenc.getDate() + 7);

  const miCodigo = await generarCodigoUnico(nombre, emailLimpio);
  let referidoPor = null;
  if (codigoReferidoInvitacion) {
    const limpio = String(codigoReferidoInvitacion).trim().toUpperCase();
    if (limpio && limpio !== miCodigo && await User.findOne({ codigoReferido: limpio })) referidoPor = limpio;
  }

  const u = new User({
    nombre, email: emailLimpio, emailLimpio, fingerprint, yaUsoTrial: true,
    password: await bcrypt.hash(password, 10), cuenta_activa: 1,
    fecha_vencimiento: fechaVenc, codigoReferido: miCodigo, referidoPor
  });
  await u.save();

  await TrialUsado.updateOne(
    { fingerprint },
    { $setOnInsert: { emailLimpio, fingerprint, userId: u._id.toString(), fecha: new Date() } },
    { upsert: true }
  ).catch(()=>{});

  return {
    id: u._id, nombre: u.nombre, email: u.email, fecha_vencimiento: u.fecha_vencimiento,
    codigoReferido: u.codigoReferido, descuentoReferido: 0, referidosQuePagaron: 0,
    referidoPor: u.referidoPor, trialGratis: !yaTuvo
  };
}
async function loginUsuario(email, password) {
  const emailLimpio = normalizarEmail(email);
  const user = await User.findOne({ $or: [{ email: emailLimpio }, { emailLimpio }] });
  if (!user || !user.password) throw new Error('Email o contraseña incorrectos');
  if (user.cuenta_activa === 0) throw new Error('Tu cuenta fue cancelada. Contactá soporte.');
  if (!await bcrypt.compare(password, user.password)) throw new Error('Email o contraseña incorrectos');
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
  const nuevaFecha = user.fecha_vencimiento && user.fecha_vencimiento > new Date() ? new Date(user.fecha_vencimiento) : new Date();
  nuevaFecha.setDate(nuevaFecha.getDate() + diasExtra);
  user.fecha_vencimiento = nuevaFecha;
  user.cuenta_activa = 1;
  await user.save();
  return { fecha_vencimiento: user.fecha_vencimiento };
}
async function buscarUsuarioPorEmail(email) {
  const emailLimpio = normalizarEmail(email);
  return await User.findOne({ $or: [{ email: emailLimpio }, { emailLimpio }] });
}
async function buscarUsuarioPorCodigoReferido(codigo) {
  if (!codigo) return null;
  const user = await User.findOne({ codigoReferido: String(codigo).trim().toUpperCase() });
  return user ? { id: user._id, nombre: user.nombre, email: user.email, codigoReferido: user.codigoReferido, descuentoReferido: user.descuentoReferido || 0 } : null;
}
async function obtenerReferidoPor(userId) {
  const user = await User.findById(userId);
  return user ? user.referidoPor || null : null;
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
  if (pagador?.premioReferidoEntregado) return { ok: false, motivo: 'ya premiado', descuentoReferido: invitador.descuentoReferido || 0 };
  const actual = invitador.descuentoReferido || 0;
  const nuevo = Math.min(tope, actual + (porcentaje || 5));
  if (nuevo > actual) {
    invitador.descuentoReferido = nuevo;
    invitador.referidosQuePagaron = (invitador.referidosQuePagaron || 0) + 1;
    await invitador.save();
  }
  if (pagador) { pagador.premioReferidoEntregado = true; await pagador.save(); }
  return { ok: true, descuentoReferido: nuevo, sumado: nuevo - actual, referidosQuePagaron: invitador.referidosQuePagaron };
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
