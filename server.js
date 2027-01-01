const express = require('express');
const { randomBytes } = require('crypto');
const zlib = require('zlib');
const { Pool } = require('pg');
const { HDNodeWallet, JsonRpcProvider, id, formatUnits, getAddress } = require('ethers');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const cors = require('cors');
require('dotenv').config();

const app = express();
const port = process.env.PORT || 3000;

// Middleware
app.use(cors());
app.use(express.json({limit:'8mb'}));

// Reduce el ancho de banda de Render sin alterar las respuestas del API.
// Solo comprime texto cuando el navegador anuncia soporte para gzip.
app.use((req, res, next) => {
    const acceptsGzip = /gzip/i.test(String(req.headers['accept-encoding'] || ''));
    if (!acceptsGzip || req.method === 'HEAD') return next();
    const originalWrite = res.write.bind(res);
    const originalEnd = res.end.bind(res);
    const chunks = [];
    let captured = false;
    const shouldCompress = () => {
        const type = String(res.getHeader('Content-Type') || '').toLowerCase();
        return type.includes('text/') || type.includes('application/json') || type.includes('application/javascript') || type.includes('text/css');
    };
    res.write = (chunk, encoding) => {
        if (chunk) { captured = true; chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding)); }
        return true;
    };
    res.end = (chunk, encoding, callback) => {
        if (chunk) { captured = true; chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding)); }
        if (!captured || res.getHeader('Content-Encoding') || !shouldCompress()) {
            const body = Buffer.concat(chunks);
            return originalEnd(body.length ? body : undefined, callback);
        }
        const body = Buffer.concat(chunks);
        zlib.gzip(body, { level: 6 }, (error, compressed) => {
            if (error) return originalEnd(body, callback);
            res.removeHeader('Content-Length');
            res.setHeader('Content-Encoding', 'gzip');
            res.setHeader('Vary', 'Accept-Encoding');
            originalEnd(compressed, callback);
        });
    };
    next();
});

function normalizarEnlaceTelegram(value) {
    const raw = String(value ?? '').trim();
    if (!raw) return '';
    let candidate = raw;
    if (candidate.startsWith('@')) candidate = `https://t.me/${candidate.slice(1)}`;
    else if (!/^https?:\/\//i.test(candidate)) candidate = `https://t.me/${candidate.replace(/^\/+/, '')}`;
    let parsed;
    try { parsed = new URL(candidate); } catch (_) { throw new Error('El contacto de Telegram no es válido'); }
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (!['t.me', 'telegram.me'].includes(host) || !parsed.pathname || parsed.pathname === '/') {
        throw new Error('El enlace debe pertenecer a t.me o telegram.me');
    }
    return parsed.toString();
}

const DIAS_ACTIVOS_DEFAULT = [1, 2, 3, 4, 5];
function normalizarDiasActivos(value) {
    let lista = value;
    if (typeof lista === 'string') {
        try { lista = JSON.parse(lista); } catch (_) { lista = lista.split(','); }
    }
    if (!Array.isArray(lista)) return DIAS_ACTIVOS_DEFAULT.slice();
    const salida = [...new Set(lista.map(Number).filter(n => Number.isInteger(n) && n >= 0 && n <= 6))].sort((a, b) => a - b);
    return salida.length ? salida : DIAS_ACTIVOS_DEFAULT.slice();
}
function obtenerDiaSemanaLima(date = new Date()) {
    const nombre = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Lima', weekday: 'short' }).format(date);
    return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(nombre);
}
function normalizarFechaLima(value) {
    if (!value) return null;
    const texto = String(value);
    const iso = texto.match(/^(\d{4}-\d{2}-\d{2})/);
    if (iso) return iso[1];
    const fecha = new Date(value);
    if (Number.isNaN(fecha.getTime())) return null;
    const partes = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Lima', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(fecha);
    const out = {};
    partes.forEach(p => { if (p.type !== 'literal') out[p.type] = p.value; });
    return out.year && out.month && out.day ? `${out.year}-${out.month}-${out.day}` : null;
}
const INGRESO_TIPOS = new Set(['ganancia','produccion','actividad','juego','tarea','tareas_cobro','canje','cupon','logro','bono','recompensa','premio']);
const APEX_REWARD_COMMISSION_PERCENT = 23;
function liquidarRecompensaUSDT(bruto) {
    const montoBruto = Math.max(0, Number(bruto) || 0);
    const comision = Number((montoBruto * APEX_REWARD_COMMISSION_PERCENT / 100).toFixed(2));
    const montoNeto = Number((montoBruto - comision).toFixed(2));
    return { montoBruto, comision, montoNeto };
}
function montoIngreso(item) {
    if (!item || typeof item !== 'object') return 0;
    const tipo = String(item.tipo || item.type || item.category || '').trim().toLowerCase();
    const estado = String(item.estado || item.status || '').trim().toLowerCase();
    if (!INGRESO_TIPOS.has(tipo) || ['rechazado','rechazada','cancelado','cancelada','anulado','anulada'].includes(estado)) return 0;
    const n = Number(item.monto ?? item.amount ?? item.valor ?? item.recompensa ?? item.premio ?? 0);
    return Number.isFinite(n) && n > 0 ? n : 0;
}
function inicioSemanaLima(date = new Date()) {
    const fecha = normalizarFechaLima(date); const [y,m,d] = fecha.split('-').map(Number);
    const utc = new Date(Date.UTC(y,m-1,d)); utc.setUTCDate(utc.getUTCDate()-utc.getUTCDay()); return utc.toISOString().slice(0,10);
}
function calcularAcumuladosDesdeHistorial(row, now = new Date()) {
    const detallado=Array.isArray(row.historial_detallado)?row.historial_detallado:[], legado=Array.isArray(row.historial)?row.historial:[], seen=new Set();
    const lista=detallado.concat(legado).filter(item=>{const k=String(item?.id??item?.fecha??item?.date??'')+'|'+String(item?.concepto??item?.description??'')+'|'+String(item?.monto??item?.amount??'');if(seen.has(k))return false;seen.add(k);return true;});
    const inicio=inicioSemanaLima(now); let total=0,semana=0;
    for(const item of lista){const m=montoIngreso(item);if(!m)continue;total+=m;const f=normalizarFechaLima(item.fecha||item.date||item.createdAt);if(f&&f>=inicio)semana+=m;}
    return {total:Math.round(total*100)/100,semana:Math.round(semana*100)/100,inicio};
}
async function reconciliarAcumulados(userId, clientOrPool = pool) {
    const q=await clientOrPool.query('SELECT total_ganado,ganado_semanal,ganado_semanal_inicio,historial,historial_detallado FROM users WHERE id=$1',[userId]); if(!q.rows.length)return null;
    const row=q.rows[0],calc=calcularAcumuladosDesdeHistorial(row),stored=Number(row.total_ganado||0),storedWeekly=Number(row.ganado_semanal||0),storedWeek=normalizarFechaLima(row.ganado_semanal_inicio);
    const total=Math.max(Number.isFinite(stored)?stored:0,calc.total);
    // Nunca reducir un acumulado válido de la semana actual por un historial
    // incompleto o por una actualización enviada con datos antiguos.
    const semanal=storedWeek===calc.inicio ? Math.max(Number.isFinite(storedWeekly)?storedWeekly:0,calc.semana) : calc.semana;
    const u=await clientOrPool.query('UPDATE users SET total_ganado=$1,ganado_semanal=$2,ganado_semanal_inicio=$3 WHERE id=$4 RETURNING *',[total,semanal,calc.inicio,userId]); return u.rows[0]||null;
}
async function ensureTaskColumnsInternal() {
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS configuracion (
                id SERIAL PRIMARY KEY,
                tiempo_produccion INTEGER DEFAULT 10,
                puntos_por_codigo INTEGER DEFAULT 10,
                minimo_retiro NUMERIC(18,6) DEFAULT 10,
                comision_retiro_porcentaje NUMERIC(8,4) DEFAULT 23,
                telegram_soporte_url TEXT DEFAULT '',
                updated_at TIMESTAMP DEFAULT NOW()
            )
        `);
        await pool.query(`
            ALTER TABLE configuracion
            ADD COLUMN IF NOT EXISTS tareas_config JSONB DEFAULT '[]'::jsonb,
            ADD COLUMN IF NOT EXISTS tareas_activacion TIMESTAMP,
            ADD COLUMN IF NOT EXISTS tareas_pausadas BOOLEAN DEFAULT FALSE,
            ADD COLUMN IF NOT EXISTS tareas_autorizadas BOOLEAN DEFAULT FALSE,
            ADD COLUMN IF NOT EXISTS tareas_activacion_dia DATE,
            ADD COLUMN IF NOT EXISTS tareas_dias_activos JSONB DEFAULT '[1,2,3,4,5]'::jsonb,
            ADD COLUMN IF NOT EXISTS juegos_config JSONB DEFAULT '{}'::jsonb,
            ADD COLUMN IF NOT EXISTS catalogos_config JSONB DEFAULT '{}'::jsonb,
            ADD COLUMN IF NOT EXISTS hora_cobro VARCHAR(5) DEFAULT '20:00',
            ADD COLUMN IF NOT EXISTS minimo_retiro NUMERIC(18,6) DEFAULT 10,
            ADD COLUMN IF NOT EXISTS comision_retiro_porcentaje NUMERIC(8,4) DEFAULT 23,
            ADD COLUMN IF NOT EXISTS telegram_soporte_url TEXT DEFAULT '',
            ADD COLUMN IF NOT EXISTS deposit_monitor_enabled BOOLEAN NOT NULL DEFAULT FALSE,
            ADD COLUMN IF NOT EXISTS deposit_monitor_enabled_until DATE,
            ADD COLUMN IF NOT EXISTS puntos_por_plan JSONB DEFAULT '{"Temporal":5,"Trader":8,"Analista":13,"Gestor":17,"Master":27,"Elite":42}'::jsonb
        `);
        await pool.query(`
            ALTER TABLE users
            ADD COLUMN IF NOT EXISTS tareas_completadas_hoy JSONB DEFAULT '[]'::jsonb,
            ADD COLUMN IF NOT EXISTS ultima_fecha_tareas TEXT,
            ADD COLUMN IF NOT EXISTS racha_dias INTEGER DEFAULT 0,
            ADD COLUMN IF NOT EXISTS cobro_tareas_fecha DATE,
            ADD COLUMN IF NOT EXISTS cobro_tareas_monto NUMERIC DEFAULT 0,
            ADD COLUMN IF NOT EXISTS plan_activo BOOLEAN DEFAULT TRUE,
            ADD COLUMN IF NOT EXISTS nivel_autorizado INTEGER DEFAULT 0,
            ADD COLUMN IF NOT EXISTS wallet_index INTEGER,
            ADD COLUMN IF NOT EXISTS wallet_created_at TIMESTAMP,
            ADD COLUMN IF NOT EXISTS admin_permissions JSONB NOT NULL DEFAULT '{}'::jsonb,
            ADD COLUMN IF NOT EXISTS admin_active BOOLEAN NOT NULL DEFAULT TRUE,
            ADD COLUMN IF NOT EXISTS total_ganado NUMERIC(18,6) NOT NULL DEFAULT 0,
            ADD COLUMN IF NOT EXISTS ganado_semanal NUMERIC(18,6) NOT NULL DEFAULT 0,
            ADD COLUMN IF NOT EXISTS ganado_semanal_inicio DATE DEFAULT CURRENT_DATE
        `);
        await pool.query(`
            ALTER TABLE configuracion
            ADD COLUMN IF NOT EXISTS tareas_config JSONB DEFAULT '[]'::jsonb,
            ADD COLUMN IF NOT EXISTS tareas_activacion DATE,
            ADD COLUMN IF NOT EXISTS tareas_pausadas BOOLEAN DEFAULT false,
            ADD COLUMN IF NOT EXISTS deposit_scanned_block BIGINT DEFAULT 0,
            ADD COLUMN IF NOT EXISTS minimo_retiro NUMERIC(18,6) DEFAULT 10,
            ADD COLUMN IF NOT EXISTS comision_retiro_porcentaje NUMERIC(8,4) DEFAULT 23,
            ADD COLUMN IF NOT EXISTS telegram_soporte_url TEXT DEFAULT '',
            ADD COLUMN IF NOT EXISTS puntos_por_plan JSONB DEFAULT '{"Temporal":5,"Trader":8,"Analista":13,"Gestor":17,"Master":27,"Elite":42}'::jsonb
        `);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS polygon_deposits (
                id BIGSERIAL PRIMARY KEY,
                tx_hash TEXT NOT NULL,
                log_index INTEGER NOT NULL DEFAULT 0,
                user_id INTEGER NOT NULL REFERENCES users(id),
                token_contract TEXT NOT NULL,
                from_address TEXT NOT NULL,
                to_address TEXT NOT NULL,
                amount NUMERIC(36, 18) NOT NULL,
                block_number BIGINT NOT NULL,
                confirmations INTEGER NOT NULL DEFAULT 0,
                status TEXT NOT NULL DEFAULT 'pending',
                credited_at TIMESTAMPTZ,
                raw_log JSONB,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                UNIQUE (tx_hash, log_index)
            )
        `);
        await pool.query('CREATE INDEX IF NOT EXISTS idx_polygon_deposits_user ON polygon_deposits(user_id)');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_polygon_deposits_status ON polygon_deposits(status)');
        await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS uq_polygon_deposits_tx_log ON polygon_deposits(tx_hash, log_index)');
    } catch (error) {
        console.error('Error preparando columnas de tareas:', error.message);
    }
}
let ensureTaskColumnsInFlight = null;
async function ensureTaskColumns() {
    if (ensureTaskColumnsInFlight) return ensureTaskColumnsInFlight;
    ensureTaskColumnsInFlight = ensureTaskColumnsInternal().finally(() => {
        ensureTaskColumnsInFlight = null;
    });
    return ensureTaskColumnsInFlight;
}

// ============================================================
// MIDDLEWARE DE AUTENTICACIÓN
// ============================================================
const authenticate = async (req, res, next) => {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) {
        return res.status(401).json({ error: 'Token no proporcionado' });
    }
    
    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        const result = await pool.query(
            'SELECT * FROM users WHERE id = $1',
            [decoded.userId]
        );
        
        if (result.rows.length === 0) {
            return res.status(401).json({ error: 'Usuario no encontrado' });
        }
        
        req.user = result.rows[0];
        req.userId = decoded.userId;
        next();
    } catch (error) {
        console.error('Error en autenticación:', error);
        return res.status(401).json({ error: 'Token inválido' });
    }
};

// ============================================================
// MIDDLEWARE PARA VERIFICAR SI ES ADMIN
// ============================================================
const ADMIN_PERMISSIONS = ['usuarios', 'tareas', 'actividades', 'depositos', 'retiros', 'configuracion', 'notificaciones', 'minijuegos', 'referidos'];
function normalizarPermisos(value) {
    const source = value && typeof value === 'object' ? value : {};
    return ADMIN_PERMISSIONS.reduce((out, key) => { out[key] = source[key] === true; return out; }, {});
}
function flagTrue(value) {
    return value === true || value === 1 || ['true', '1', 't', 'yes', 'si'].includes(String(value ?? '').trim().toLowerCase());
}
function flagActive(value) {
    return value !== false && !['false', '0', 'f', 'no'].includes(String(value ?? '').trim().toLowerCase());
}
function tienePermisoAdmin(user, permission) {
    if (!user || !flagTrue(user.es_admin) || !flagActive(user.admin_active)) return false;
    if (flagTrue(user.es_super_admin)) return true;
    return normalizarPermisos(user.admin_permissions)[permission] === true;
}
function permisoRequeridoParaRuta(req) {
    const path = String(req.path || '');
    if (/deposit/i.test(path)) return 'depositos';
    if (/notification/i.test(path)) return 'notificaciones';
    if (/minigame|game/i.test(path)) return 'minijuegos';
    if (/task|tarea/i.test(path)) return 'tareas';
    if (/withdraw|retiro|canje/i.test(path)) return 'retiros';
    if (/config|catalog|code|codigo/i.test(path)) return 'configuracion';
    if (/activ|premio|logro|cupon/i.test(path)) return 'actividades';
    if (/refer/i.test(path)) return 'referidos';
    if (/user|usuario/i.test(path)) return 'usuarios';
    return null;
}
async function notificarAdministradores({tipo, titulo, descripcion, entidadId, metadata = {}}) {
    try {
        await crearNotificacion({
            userId: null,
            tipo: String(tipo || 'solicitud'),
            titulo: String(titulo || 'Nueva solicitud'),
            descripcion: String(descripcion || ''),
            accion: 'revisar',
            entidadId: entidadId == null ? null : String(entidadId),
            metadata
        });
    } catch (error) {
        console.error('No se pudo notificar a los administradores:', error.message);
    }
}

const isAdmin = async (req, res, next) => {
    if (!req.user || !flagTrue(req.user.es_admin) || !flagActive(req.user.admin_active)) {
        return res.status(403).json({ error: 'Acceso denegado. Se requieren privilegios de administrador.' });
    }
    // Cuentas antiguas sin permisos configurados conservan compatibilidad total.
    const configured = req.user.admin_permissions && typeof req.user.admin_permissions === 'object' && Object.keys(req.user.admin_permissions).length > 0;
    const required = permisoRequeridoParaRuta(req);
    if (configured && required && !tienePermisoAdmin(req.user, required)) {
        return res.status(403).json({ error: `Acceso denegado. Tu Sub-Admin no tiene permiso para el módulo ${required}.` });
    }
    next();
};
const requireSuperAdmin = [authenticate, async (req, res, next) => {
    if (!req.user || !flagTrue(req.user.es_super_admin) || !flagActive(req.user.admin_active)) {
        return res.status(403).json({ error: 'Solo el SuperAdmin puede realizar esta acción.' });
    }
    next();
}];

// Conexión a NeonTech
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 20,
  connectionTimeoutMillis: 10000,
  query_timeout: 15000,
  statement_timeout: 15000,
  idle_in_transaction_session_timeout: 30000
});
const REFERIDO_CARACTERES = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function generarCandidatoCodigoReferido() {
    const bytes = randomBytes(6);
    return Array.from(bytes, byte => REFERIDO_CARACTERES[byte % REFERIDO_CARACTERES.length]).join('');
}
async function generarCodigoReferidoCorto() {
    for (let intento = 0; intento < 12; intento += 1) {
        const sufijo = generarCandidatoCodigoReferido();
        const candidato = 'APEX' + sufijo;
        const existente = await pool.query(`
            SELECT 1 FROM users
            WHERE UPPER(TRIM(codigo_referido)) = $1
               OR UPPER(TRIM(codigo_referido)) = $2
               OR (LEFT(UPPER(TRIM(codigo_referido)), 4) = 'APEX'
                   AND RIGHT(UPPER(TRIM(codigo_referido)), 6) = $2)
            LIMIT 1
        `, [candidato, sufijo]);
        if (!existente.rows.length) return candidato;
    }
    throw new Error('No se pudo generar un código de referido disponible');
}
ensureTaskColumns();
async function ensureApexLoansSchema() {
    await pool.query(`CREATE TABLE IF NOT EXISTS apex_loans (
        id BIGSERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
        outstanding NUMERIC(14,2) NOT NULL CHECK (outstanding >= 0),
        status TEXT NOT NULL DEFAULT 'pendiente',
        issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        created_by INTEGER REFERENCES users(id),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await pool.query(`CREATE TABLE IF NOT EXISTS apex_loan_payments (
        id BIGSERIAL PRIMARY KEY,
        loan_id BIGINT NOT NULL REFERENCES apex_loans(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
        paid_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        created_by INTEGER REFERENCES users(id)
    )`);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_apex_loans_user ON apex_loans(user_id, issued_at DESC)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_apex_loan_payments_loan ON apex_loan_payments(loan_id, paid_at DESC)');
}
function loanHistoryItem(type, amount, concept, date, loanId) { return { tipo:type, monto:Number(amount), concepto:concept, fecha:new Date(date).toISOString(), estado:'completado', loanId:Number(loanId) }; }
async function apexUserLoans(userId) {
    const loansQ=await pool.query('SELECT * FROM apex_loans WHERE user_id=$1 ORDER BY issued_at DESC',[userId]);
    const userHistoryQ=await pool.query('SELECT historial_detallado FROM users WHERE id=$1',[userId]);
    const paymentsQ=await pool.query('SELECT id,loan_id,amount,paid_at FROM apex_loan_payments WHERE user_id=$1 ORDER BY paid_at DESC',[userId]);
    const byLoan={}; paymentsQ.rows.forEach(x=>{(byLoan[x.loan_id] ||= []).push({id:x.id,amount:Number(x.amount),paidAt:x.paid_at})});
    const loans=loansQ.rows.map(x=>({...x,amount:Number(x.amount),outstanding:Number(x.outstanding),payments:byLoan[x.id]||[]}));
    const totalPrestado=loans.reduce((a,x)=>a+x.amount,0), totalAbonado=loans.reduce((a,x)=>a+x.payments.reduce((b,y)=>b+y.amount,0),0), debe=loans.reduce((a,x)=>a+x.outstanding,0);
    const history=Array.isArray(userHistoryQ.rows[0]?.historial_detallado)?userHistoryQ.rows[0].historial_detallado.filter(x=>['prestamo_otorgado','abono_prestamo','ajuste_prestamo'].includes(String(x?.tipo||''))):[];
    return {loans,history,summary:{totalPrestado,totalAbonado,debe}};
}
ensureApexLoansSchema().catch(error=>console.error('Apex loans schema:',error.message));

let apexUserReferralGoalsSchemaPromise = null;
async function ensureApexUserReferralGoalsSchema() {
    if (!apexUserReferralGoalsSchemaPromise) {
        apexUserReferralGoalsSchemaPromise = (async () => {
            await pool.query(`CREATE TABLE IF NOT EXISTS apex_user_referral_goals (
                user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
                target INTEGER NOT NULL DEFAULT 2 CHECK (target >= 1 AND target <= 1000),
                manual_plan_acquired_at TIMESTAMPTZ,
                deadline_adjust_days INTEGER NOT NULL DEFAULT 0,
                deadline_adjusted_at TIMESTAMPTZ,
                manual_status TEXT,
                manual_status_note TEXT,
                manual_status_invitee_id INTEGER,
                extra_days_until TIMESTAMPTZ,
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )`);
            await pool.query(`ALTER TABLE apex_user_referral_goals
                ADD COLUMN IF NOT EXISTS manual_plan_acquired_at TIMESTAMPTZ,
                ADD COLUMN IF NOT EXISTS deadline_adjust_days INTEGER NOT NULL DEFAULT 0,
                ADD COLUMN IF NOT EXISTS deadline_adjusted_at TIMESTAMPTZ,
                ADD COLUMN IF NOT EXISTS manual_status TEXT,
                ADD COLUMN IF NOT EXISTS manual_status_note TEXT,
                ADD COLUMN IF NOT EXISTS manual_status_invitee_id INTEGER,
                ADD COLUMN IF NOT EXISTS extra_days_until TIMESTAMPTZ`);
            await pool.query(`CREATE TABLE IF NOT EXISTS apex_user_referral_actions (
                request_key TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                action TEXT NOT NULL,
                payload JSONB NOT NULL DEFAULT '{}'::jsonb,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )`);
        })();
    }
    try {
        await apexUserReferralGoalsSchemaPromise;
    } catch (error) {
        apexUserReferralGoalsSchemaPromise = null;
        throw error;
    }
}
ensureApexUserReferralGoalsSchema().catch(error=>console.error('Apex referral goals schema:',error.message));

async function ensureNotificationTable() {
    try {
        await pool.query(`CREATE TABLE IF NOT EXISTS notifications (
            id BIGSERIAL PRIMARY KEY,
            user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
            tipo TEXT NOT NULL,
            titulo TEXT NOT NULL,
            descripcion TEXT NOT NULL DEFAULT '',
            accion TEXT NOT NULL DEFAULT 'informativa',
            entidad_id TEXT,
            metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
            leido BOOLEAN NOT NULL DEFAULT FALSE,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`);
        await pool.query('CREATE INDEX IF NOT EXISTS idx_notifications_created ON notifications(created_at DESC)');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, created_at DESC)');
    } catch (error) { console.error('Error preparando notificaciones:', error.message); }
}
ensureNotificationTable();
async function crearNotificacion({ userId = null, tipo, titulo, descripcion = '', accion = 'informativa', entidadId = null, metadata = {} }) {
    if (!tipo || !titulo) return null;
    const result = await pool.query(`INSERT INTO notifications (user_id, tipo, titulo, descripcion, accion, entidad_id, metadata) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb) RETURNING *`, [userId, String(tipo), String(titulo), String(descripcion), String(accion), entidadId == null ? null : String(entidadId), JSON.stringify(metadata || {})]);
    return result.rows[0];
}

function derivarDireccionDeposito(walletIndex) {
    const mnemonic = String(process.env.APEX_DEPOSIT_MNEMONIC || '').trim();
    if (!mnemonic) throw new Error('APEX_DEPOSIT_MNEMONIC no está configurada en Render');
    return HDNodeWallet.fromPhrase(mnemonic, undefined, "m/44'/60'/0'/0/" + Number(walletIndex)).address;
}
async function asegurarBilleteraUsuario(userId) {
    const actual = await pool.query('SELECT id, polygon_address, wallet_index FROM users WHERE id = $1', [userId]);
    if (!actual.rows.length) throw new Error('Usuario no encontrado');
    const row = actual.rows[0];
    if (row.polygon_address && row.wallet_index !== null && row.wallet_index !== undefined) return row;
    const address = derivarDireccionDeposito(Number(row.id));
    const saved = await pool.query('UPDATE users SET polygon_address = $1, wallet_index = $2, wallet_created_at = COALESCE(wallet_created_at, NOW()) WHERE id = $3 RETURNING id, polygon_address, wallet_index, wallet_created_at', [address, Number(row.id), userId]);
    return saved.rows[0];
}

// ============================================================
// MONITOR DE DEPÓSITOS USDT0 EN POLYGON MAINNET
// ============================================================
const DEPOSIT_MONITOR_VERSION = 'v18-erc20-raw-value-rpc-fallback';
const POLYGON_TOKEN_CONTRACT = '0xc2132D05D31c914a87C6611C10748AEb04B58e8F'.toLowerCase();
const POLYGON_TRANSFER_TOPIC = id('Transfer(address,address,uint256)');
const POLYGON_TOKEN_DECIMALS = 6;
const DEPOSIT_CONFIRMATIONS = Math.max(1, Number(process.env.DEPOSIT_CONFIRMATIONS || 10));
const DEPOSIT_SCAN_INTERVAL_MS = Math.max(300000, Number(process.env.DEPOSIT_SCAN_INTERVAL_MS || 300000));
const POLYGON_PUBLIC_FALLBACKS = ['https://polygon-rpc.com', 'https://polygon.publicnode.com', 'https://polygon.drpc.org'];
const POLYGON_RPC_CONFIGURED = String(process.env.POLYGON_RPC_URLS || process.env.POLYGON_RPC_URL || '').split(',').map(x => x.trim()).filter(Boolean);
const POLYGON_RPC_URLS = Array.from(new Set([...POLYGON_RPC_CONFIGURED, ...POLYGON_PUBLIC_FALLBACKS]));
let activeRpcUrl = null;
let monitorRunning = false;
async function rpcCall(method, params) {
    const configuredUrls = method.startsWith('alchemy_') ? POLYGON_RPC_URLS.filter(x => /alchemy\.com/i.test(x)) : POLYGON_RPC_URLS;
    const urls = activeRpcUrl && configuredUrls.includes(activeRpcUrl) ? [activeRpcUrl, ...configuredUrls.filter(x => x !== activeRpcUrl)] : configuredUrls;
    let lastError;
    for (const rpcUrl of urls) {
        try {
            const response = await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method, params }) });
            const raw = await response.text();
            let body;
            try { body = JSON.parse(raw); } catch (_) { body = { error: { message: raw.slice(0, 500) } }; }
            if (!response.ok || body.error) throw new Error(`${body.error?.message || raw.slice(0, 500) || `HTTP ${response.status}`} [${method}]`);
            activeRpcUrl = rpcUrl;
            return body.result;
        } catch (error) { lastError = error; if (/monthly capacity|rate limit|quota|too many requests|429/i.test(String(error.message || ''))) console.warn(`RPC Polygon limitado; se prueba el siguiente respaldo (${new URL(rpcUrl).host})`); if (activeRpcUrl === rpcUrl) activeRpcUrl = null; }
    }
    throw new Error(`${method}: ${lastError?.message || 'sin RPC disponible'}`);
}
function topicAddress(topic) { return getAddress('0x' + String(topic).slice(-40)).toLowerCase(); }
function montoTransferenciaToken(transfer) {
    const directo = Number(transfer?.value);
    if (Number.isFinite(directo) && directo > 0) return directo;
    const rawValue = transfer?.rawContract?.value;
    if (typeof rawValue !== 'string' || !/^0x[0-9a-f]+$/i.test(rawValue)) return 0;
    try {
        const rawDecimal = String(transfer?.rawContract?.decimal || '');
        const decimal = rawDecimal ? (rawDecimal.toLowerCase().startsWith('0x') ? parseInt(rawDecimal, 16) : parseInt(rawDecimal, 10)) : POLYGON_TOKEN_DECIMALS;
        return Number(formatUnits(BigInt(rawValue), Number.isInteger(decimal) && decimal >= 0 && decimal <= 36 ? decimal : POLYGON_TOKEN_DECIMALS));
    } catch (_) { return 0; }
}
async function rpcGetLogs(filter) {
    const payload = {
        jsonrpc: '2.0',
        id: Date.now() + Math.floor(Math.random() * 1000),
        method: 'eth_getLogs',
        params: [{
            address: filter.address,
            topics: filter.topics,
            fromBlock: '0x' + Number(filter.fromBlock).toString(16),
            toBlock: '0x' + Number(filter.toBlock).toString(16)
        }]
    };
    const result = await rpcCall(payload.method, payload.params);
    return Array.isArray(result) ? result : [];
}
async function acreditarDeposito(deposito) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const locked = await client.query('SELECT * FROM polygon_deposits WHERE id = $1 FOR UPDATE', [deposito.id]);
        if (!locked.rows.length || locked.rows[0].status === 'credited') { await client.query('ROLLBACK'); return false; }
        const d = locked.rows[0];
        const u = await client.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [d.user_id]);
        if (!u.rows.length) throw new Error('Usuario del depósito no encontrado');
        const user = u.rows[0], amount = Number(d.amount || 0), history = Array.isArray(user.historial_detallado) ? user.historial_detallado : [];
        history.push({ tipo: 'deposito', concepto: 'Depósito USDT0 confirmado en Polygon', monto: amount, tx_hash: d.tx_hash, fecha: new Date().toISOString(), estado: 'confirmado', red: 'Polygon Mainnet' });
        await client.query('UPDATE users SET balance = COALESCE(balance,0) + $1, historial_detallado = $2 WHERE id = $3', [amount, JSON.stringify(history), d.user_id]);
        await client.query("UPDATE polygon_deposits SET status = 'credited', credited_at = NOW(), updated_at = NOW() WHERE id = $1", [d.id]);
        await client.query('COMMIT');
        try { await crearNotificacion({ userId: d.user_id, tipo: 'deposito', titulo: 'Depósito acreditado', descripcion: `${amount} USDT0 acreditados en tu saldo`, accion: 'informativa', entidadId: `${d.tx_hash}:${d.log_index}`, metadata: { tx_hash: d.tx_hash, amount, network: 'Polygon Mainnet' } }); } catch (notificationError) { console.error('No se pudo crear notificación de depósito:', notificationError.message); }
        console.log(`Depósito acreditado: ${amount} USDT0 para usuario ${d.user_id}, tx ${d.tx_hash}`);
        return true;
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
}
async function obtenerTransferenciasAlchemy(toAddress, fromBlock, toBlock) {
    const transfers = [];
    const maxRange = 1000;
    for (let chunkStart = Math.max(0, fromBlock); chunkStart <= toBlock; chunkStart += maxRange) {
        const chunkEnd = Math.min(toBlock, chunkStart + maxRange - 1);
        let pageKey;
        do {
            const params = {
                fromBlock: '0x' + chunkStart.toString(16),
                toBlock: '0x' + chunkEnd.toString(16),
                toAddress,
                category: ['erc20'],
                contractAddresses: [POLYGON_TOKEN_CONTRACT],
                excludeZeroValue: true,
                withMetadata: false,
                maxCount: '0x3e8'
            };
            if (pageKey) params.pageKey = pageKey;
            console.log(`Monitor Polygon: consultando alchemy_getAssetTransfers ${chunkStart}-${chunkEnd} para ${toAddress}`);
            const result = await rpcCall('alchemy_getAssetTransfers', [params]);
            if (Array.isArray(result?.transfers)) transfers.push(...result.transfers);
            pageKey = result?.pageKey || null;
        } while (pageKey);
    }
    return transfers;
}
async function obtenerTransferenciasRpc(toAddress, fromBlock, toBlock) {
    const transfers = [];
    const maxRange = 1000;
    const topicTo = '0x' + String(toAddress).replace(/^0x/i, '').padStart(64, '0');
    for (let chunkStart = Math.max(0, fromBlock); chunkStart <= toBlock; chunkStart += maxRange) {
        const chunkEnd = Math.min(toBlock, chunkStart + maxRange - 1);
        const logs = await rpcGetLogs({ address: POLYGON_TOKEN_CONTRACT, topics: [POLYGON_TRANSFER_TOPIC, null, topicTo], fromBlock: chunkStart, toBlock: chunkEnd });
        for (const log of logs) {
            if (!log.transactionHash || typeof log.data !== 'string') continue;
            transfers.push({ hash: log.transactionHash, value: null, rawContract: { value: log.data, address: POLYGON_TOKEN_CONTRACT, decimal: '0x6' } });
        }
    }
    return transfers;
}
async function obtenerLogTransferVerificado(txHash, toAddress) {
    const receipt = await rpcCall('eth_getTransactionReceipt', [txHash]);
    if (!receipt || receipt.status !== '0x1' || !Array.isArray(receipt.logs)) return null;
    const wantedTo = String(toAddress).toLowerCase();
    for (const log of receipt.logs) {
        if (String(log.address || '').toLowerCase() !== POLYGON_TOKEN_CONTRACT) continue;
        if (!Array.isArray(log.topics) || log.topics.length < 3 || String(log.topics[0]).toLowerCase() !== POLYGON_TRANSFER_TOPIC.toLowerCase()) continue;
        let to;
        try { to = topicAddress(log.topics[2]); } catch (_) { continue; }
        if (to !== wantedTo) continue;
        let from;
        try { from = topicAddress(log.topics[1]); } catch (_) { from = '0x0000000000000000000000000000000000000000'; }
        return { log, from, to, logIndex: parseInt(log.logIndex || log.index || '0x0', 16), blockNumber: parseInt(receipt.blockNumber || '0x0', 16), blockHash: receipt.blockHash };
    }
    return null;
}
async function monitorDepositosPolygon({ force = false } = {}) {
    const todayLima = normalizarFechaLima(new Date());
    if (!force) {
        const setting = await pool.query('SELECT deposit_monitor_enabled, deposit_monitor_enabled_until FROM configuracion WHERE id = 1');
        const enabledToday = setting.rows[0]?.deposit_monitor_enabled === true && String(setting.rows[0]?.deposit_monitor_enabled_until || '') === todayLima;
        if (!enabledToday) return { skipped: true, reason: 'manual_mode' };
    }
    if (monitorRunning) return { skipped: true, reason: 'already_running' };
    monitorRunning = true;
    try {
        await ensureTaskColumns();
        const latest = parseInt(await rpcCall('eth_blockNumber', []), 16);
        const configuredLookback = Number(process.env.DEPOSIT_LOOKBACK_BLOCKS || 50000);
        const lookback = Math.min(50000, Math.max(100, Number.isFinite(configuredLookback) ? configuredLookback : 50000));
        const fromBlock = Math.max(0, latest - lookback), toBlock = latest;
        const users = await pool.query("SELECT id, LOWER(polygon_address) AS polygon_address FROM users WHERE polygon_address IS NOT NULL AND polygon_address LIKE '0x%'");
        const validAddress = /^0x[a-f0-9]{40}$/i;
        const invalidUsers = users.rows.filter(u => !validAddress.test(String(u.polygon_address || '')));
        if (invalidUsers.length) console.warn(`Monitor Polygon: ${invalidUsers.length} dirección(es) inválida(s) ignorada(s): ${invalidUsers.map(u => `usuario ${u.id} (${String(u.polygon_address).slice(0, 18)}...)`).join(', ')}`);
        const addressMap = new Map(users.rows.filter(u => validAddress.test(String(u.polygon_address || ''))).map(u => [String(u.polygon_address).toLowerCase(), u.id]));
        if (addressMap.size) {
            console.log(`Monitor Polygon: Transfers API hacia ${addressMap.size} dirección(es), rango ${fromBlock}-${toBlock}`);
            let detected = 0;
            for (const [address, userId] of addressMap.entries()) {
                let transfers = [];
                try { transfers = await obtenerTransferenciasAlchemy(address, fromBlock, toBlock); }
                catch (error) { console.warn(`Monitor Polygon: Alchemy no disponible para ${address}: ${error.message}`); }
                if (!transfers.length) {
                    try { transfers = await obtenerTransferenciasRpc(address, fromBlock, toBlock); }
                    catch (error) { console.warn(`Monitor Polygon: escaneo directo fallido para ${address}: ${error.message}`); }
                }
                for (const transfer of transfers) {
                    const txHash = transfer.hash;
                    if (!txHash) continue;
                    const verified = await obtenerLogTransferVerificado(txHash, address);
                    if (!verified) continue;
                    const amount = montoTransferenciaToken(transfer);
                    if (!(amount > 0)) continue;
                    const inserted = await pool.query(`INSERT INTO polygon_deposits (tx_hash, log_index, user_id, token_contract, from_address, to_address, amount, block_number, confirmations, status, raw_log) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending',$10::jsonb) ON CONFLICT (tx_hash, log_index) DO NOTHING RETURNING id`, [txHash, verified.logIndex, userId, POLYGON_TOKEN_CONTRACT, verified.from, verified.to, amount, verified.blockNumber, Math.max(0, latest - verified.blockNumber + 1), JSON.stringify({ blockHash: verified.blockHash, topics: verified.log.topics, data: verified.log.data, source: 'alchemy_getAssetTransfers' })]);
                    if (inserted.rows.length) { detected++; console.log(`Depósito detectado: ${amount} USDT0 para usuario ${userId}, tx ${txHash}, log_index ${verified.logIndex}`); }
                }
            }
            if (detected) console.log(`Monitor Polygon: ${detected} depósito(s) nuevo(s) registrado(s)`);
            console.log(`Monitor Polygon: Transfers API completada (${fromBlock}-${toBlock})`);
        }
        const pending = await pool.query("SELECT * FROM polygon_deposits WHERE status = 'pending' AND token_contract = $1", [POLYGON_TOKEN_CONTRACT]);
        for (const d of pending.rows) {
            const confirmations = Math.max(0, latest - Number(d.block_number) + 1);
            await pool.query('UPDATE polygon_deposits SET confirmations = $1, updated_at = NOW() WHERE id = $2', [confirmations, d.id]);
            if (confirmations >= DEPOSIT_CONFIRMATIONS) await acreditarDeposito(d);
        }
    } catch (error) { console.error('Monitor Polygon:', error.message); }
    finally { monitorRunning = false; }
}
setTimeout(function(){ console.log(`Monitor Polygon ${DEPOSIT_MONITOR_VERSION}: Alchemy Transfers API + eth_getTransactionReceipt, contrato ${POLYGON_TOKEN_CONTRACT}`); monitorDepositosPolygon(); setInterval(monitorDepositosPolygon, DEPOSIT_SCAN_INTERVAL_MS); }, 12000);

// ============================================================
// RUTAS PÚBLICAS
// ============================================================

app.get('/', (req, res) => {
  res.send('Servidor funcionando correctamente');
});
app.get('/api/deposit-monitor-status', (req, res) => {
    res.json({ version: DEPOSIT_MONITOR_VERSION, automatic_monitor: false, manual_sync_required: true, mnemonic_configured: Boolean(process.env.APEX_DEPOSIT_MNEMONIC), rpc_mode: 'alchemy_getAssetTransfers_chunked_plus_eth_getTransactionReceipt_plus_eth_getLogs', rpc_endpoints: POLYGON_RPC_URLS.map(x => { try { return new URL(x).host; } catch (_) { return 'invalid'; } }), batch_size: 500, lookback_blocks: Math.min(50000, Math.max(100, Number.isFinite(Number(process.env.DEPOSIT_LOOKBACK_BLOCKS || 50000)) ? Number(process.env.DEPOSIT_LOOKBACK_BLOCKS || 50000) : 50000)), token_contract: POLYGON_TOKEN_CONTRACT, confirmations: DEPOSIT_CONFIRMATIONS });
});

app.get('/test', (req, res) => {
  res.json({ mensaje: 'Backend funcionando correctamente' });
});

// ============================================================
// NOTIFICACIONES PERSISTENTES
// ============================================================
app.get('/api/admin/notifications', authenticate, isAdmin, async (req, res) => {
    try {
        await ensureNotificationTable();
        const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100));
        const r = await pool.query(`SELECT n.*, u.nombre AS usuario, u.apellido, u.telefono FROM notifications n LEFT JOIN users u ON u.id=n.user_id ORDER BY n.created_at DESC LIMIT $1`, [limit]);
        res.json({ notifications: r.rows });
    } catch (e) { console.error('Error cargando notificaciones admin:', e); res.status(500).json({ error: 'No se pudieron cargar las notificaciones' }); }
});
app.get('/api/user/notifications', authenticate, async (req, res) => {
    try {
        await ensureNotificationTable();
        const r = await pool.query(`SELECT * FROM notifications WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100`, [req.userId]);
        res.json({ notifications: r.rows });
    } catch (e) { res.status(500).json({ error: 'No se pudieron cargar las notificaciones' }); }
});
app.patch('/api/admin/notifications/:id/read', authenticate, isAdmin, async (req, res) => {
    try { const r = await pool.query('UPDATE notifications SET leido=TRUE WHERE id=$1 RETURNING *', [req.params.id]); if (!r.rows.length) return res.status(404).json({error:'Notificación no encontrada'}); res.json({notification:r.rows[0]}); }
    catch (e) { res.status(500).json({error:'No se pudo marcar la notificación'}); }
});
app.patch('/api/user/notifications/:id/read', authenticate, async (req, res) => {
    try { const r = await pool.query('UPDATE notifications SET leido=TRUE WHERE id=$1 AND user_id=$2 RETURNING *', [req.params.id, req.userId]); if (!r.rows.length) return res.status(404).json({error:'Notificación no encontrada'}); res.json({notification:r.rows[0]}); }
    catch (e) { res.status(500).json({error:'No se pudo marcar la notificación'}); }
});
app.post('/api/admin/notifications/read-all', authenticate, isAdmin, async (req, res) => {
    try { await pool.query('UPDATE notifications SET leido=TRUE WHERE leido=FALSE'); res.json({message:'Notificaciones marcadas como leídas'}); }
    catch (e) { res.status(500).json({error:'No se pudieron marcar las notificaciones'}); }
});
app.delete('/api/admin/notifications', authenticate, isAdmin, async (req, res) => {
    try { await pool.query('DELETE FROM notifications'); res.json({message:'Notificaciones eliminadas'}); }
    catch (e) { res.status(500).json({error:'No se pudieron eliminar las notificaciones'}); }
});

// Registro persistente de depósitos para el panel administrativo.
app.get('/api/admin/deposits', authenticate, isAdmin, async (req, res) => {
    try {
        const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100));
        const result = await pool.query(`
            SELECT d.id, d.user_id, d.tx_hash, d.log_index, d.amount,
                   d.block_number, d.confirmations, d.status,
                   d.token_contract, d.created_at, d.credited_at,
                   u.nombre, u.apellido, u.telefono, u.polygon_address
            FROM polygon_deposits d
            LEFT JOIN users u ON u.id = d.user_id
            ORDER BY d.created_at DESC, d.id DESC
            LIMIT $1
        `, [limit]);
        res.json({ deposits: result.rows });
    } catch (e) {
        console.error('Error cargando depósitos admin:', e.message);
        res.status(500).json({ error: 'No se pudo cargar el registro de depósitos' });
    }
});

async function reconciliarDepositoPorHash(txHash) {
    const hash = String(txHash || '').trim();
    if (!/^0x[0-9a-f]{64}$/i.test(hash)) throw new Error('Hash de transacción inválido');
    const receipt = await rpcCall('eth_getTransactionReceipt', [hash]);
    if (!receipt || receipt.status !== '0x1') throw new Error('La transacción no está confirmada o falló');
    const latest = parseInt(await rpcCall('eth_blockNumber', []), 16);
    const blockNumber = parseInt(receipt.blockNumber || '0x0', 16);
    const confirmations = Math.max(0, latest - blockNumber + 1);
    const users = await pool.query("SELECT id, LOWER(polygon_address) AS polygon_address FROM users WHERE polygon_address IS NOT NULL");
    const addressMap = new Map(users.rows.map(u => [String(u.polygon_address || '').toLowerCase(), u.id]));
    const found = [];
    for (const log of (receipt.logs || [])) {
        if (String(log.address || '').toLowerCase() !== POLYGON_TOKEN_CONTRACT) continue;
        if (!Array.isArray(log.topics) || log.topics.length < 3 || String(log.topics[0]).toLowerCase() !== POLYGON_TRANSFER_TOPIC.toLowerCase()) continue;
        let to;
        try { to = topicAddress(log.topics[2]); } catch (_) { continue; }
        const userId = addressMap.get(String(to).toLowerCase());
        if (!userId) continue;
        const amount = montoTransferenciaToken({ value: null, rawContract: { value: log.data, decimal: '0x6' } });
        if (!(amount > 0)) continue;
        let from;
        try { from = topicAddress(log.topics[1]); } catch (_) { from = '0x0000000000000000000000000000000000000000'; }
        const logIndex = parseInt(log.logIndex || log.index || '0x0', 16);
        const inserted = await pool.query(`INSERT INTO polygon_deposits (tx_hash, log_index, user_id, token_contract, from_address, to_address, amount, block_number, confirmations, status, raw_log) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending',$10::jsonb) ON CONFLICT (tx_hash, log_index) DO NOTHING RETURNING id`, [hash, logIndex, userId, POLYGON_TOKEN_CONTRACT, from, to, amount, blockNumber, confirmations, JSON.stringify({ blockHash: receipt.blockHash, topics: log.topics, data: log.data, source: 'manual_hash_reconciliation' })]);
        const row = inserted.rows[0] || (await pool.query('SELECT id FROM polygon_deposits WHERE tx_hash=$1 AND log_index=$2', [hash, logIndex])).rows[0];
        if (row && confirmations >= DEPOSIT_CONFIRMATIONS) await acreditarDeposito({ id: row.id });
        const status = (await pool.query('SELECT status, amount, user_id, confirmations FROM polygon_deposits WHERE id=$1', [row.id])).rows[0];
        found.push(status);
    }
    if (!found.length) throw new Error('No se encontró una transferencia USDT al destino de ningún usuario APEX');
    return { txHash: hash, confirmations, deposits: found };
}

app.post('/api/admin/deposits/reconcile', authenticate, isAdmin, async (req, res) => {
    try { const result = await reconciliarDepositoPorHash(req.body?.txHash); res.json({ message: 'Depósito reconciliado', ...result }); }
    catch (error) { console.error('Error reconciliando depósito:', error.message); res.status(422).json({ error: error.message || 'No se pudo reconciliar el depósito' }); }
});

app.get('/api/admin/deposits/monitor-status', authenticate, isAdmin, async (req, res) => {
    try { await pool.query(`ALTER TABLE configuracion ADD COLUMN IF NOT EXISTS deposit_monitor_enabled BOOLEAN NOT NULL DEFAULT FALSE, ADD COLUMN IF NOT EXISTS deposit_monitor_enabled_until DATE, ADD COLUMN IF NOT EXISTS puntos_por_plan JSONB DEFAULT '{"Temporal":5,"Trader":8,"Analista":13,"Gestor":17,"Master":27,"Elite":42}'::jsonb`); const today = normalizarFechaLima(new Date()); const r = await pool.query('SELECT deposit_monitor_enabled, deposit_monitor_enabled_until FROM configuracion WHERE id=1'); const row=r.rows[0]||{}; res.json({ enabled: row.deposit_monitor_enabled===true && String(row.deposit_monitor_enabled_until||'')===today, enabledUntil: row.deposit_monitor_enabled_until || null, today }); }
    catch (e) { res.status(500).json({error:'No se pudo leer el estado del monitor'}); }
});
app.post('/api/admin/deposits/monitor-toggle', authenticate, isAdmin, async (req, res) => {
    try { await pool.query(`ALTER TABLE configuracion ADD COLUMN IF NOT EXISTS deposit_monitor_enabled BOOLEAN NOT NULL DEFAULT FALSE, ADD COLUMN IF NOT EXISTS deposit_monitor_enabled_until DATE, ADD COLUMN IF NOT EXISTS puntos_por_plan JSONB DEFAULT '{"Temporal":5,"Trader":8,"Analista":13,"Gestor":17,"Master":27,"Elite":42}'::jsonb`); const today=normalizarFechaLima(new Date()), enabled=req.body?.enabled===true; const r=await pool.query('UPDATE configuracion SET deposit_monitor_enabled=$1, deposit_monitor_enabled_until=$2, updated_at=NOW() WHERE id=1 RETURNING deposit_monitor_enabled, deposit_monitor_enabled_until',[enabled,enabled?today:null]); res.json({enabled:r.rows[0]?.deposit_monitor_enabled===true, enabledUntil:r.rows[0]?.deposit_monitor_enabled_until||null, today}); }
    catch (e) { res.status(500).json({error:'No se pudo cambiar el monitor automático'}); }
});

app.post('/api/admin/deposits/sync', authenticate, isAdmin, async (req, res) => {
    try {
        await monitorDepositosPolygon({ force: true });
        const result = await pool.query(`SELECT d.id, d.user_id, d.tx_hash, d.log_index, d.amount, d.block_number, d.confirmations, d.status, d.token_contract, d.created_at, d.credited_at, u.nombre, u.apellido, u.telefono, u.polygon_address FROM polygon_deposits d LEFT JOIN users u ON u.id=d.user_id ORDER BY d.created_at DESC, d.id DESC LIMIT 200`);
        res.json({ message: 'Monitor de depósitos ejecutado', deposits: result.rows });
    } catch (error) { console.error('Error sincronizando depósitos admin:', error.message); res.status(503).json({ error: 'No se pudo sincronizar el monitor de depósitos' }); }
});

// ============================================================
// GESTIÓN DE SUB-ADMINS: SOLO SUPERADMIN
// ============================================================
app.get('/api/superadmin/admins', ...requireSuperAdmin, async (req, res) => {
    try {
        const result = await pool.query(`SELECT id, telefono, nombre, apellido, username,
            es_admin, es_super_admin, admin_permissions, admin_active, fecha_registro
            FROM users WHERE es_admin = TRUE ORDER BY es_super_admin DESC, id ASC`);
        res.json({ admins: result.rows.map(row => ({ ...row, admin_permissions: normalizarPermisos(row.admin_permissions) })) });
    } catch (error) {
        console.error('Error listando administradores:', error);
        res.status(500).json({ error: 'No se pudieron cargar los administradores' });
    }
});
app.post('/api/superadmin/admins', ...requireSuperAdmin, async (req, res) => {
    try {
        const { telefono, nombre, apellido = '', password, password_retiro = '000000', username = null, permissions = {} } = req.body || {};
        if (!telefono || !nombre || !password || String(password).length < 6) {
            return res.status(400).json({ error: 'Teléfono, nombre y contraseña de mínimo 6 caracteres son obligatorios.' });
        }
        if (!/^\d{6,15}$/.test(String(telefono))) return res.status(400).json({ error: 'El teléfono debe contener entre 6 y 15 dígitos.' });
        const normalizedUsername = username ? String(username).trim() : null;
        const exists = await pool.query('SELECT id FROM users WHERE telefono = $1 OR ($2::text IS NOT NULL AND username = $2)', [String(telefono), normalizedUsername]);
        if (exists.rows.length) return res.status(409).json({ error: 'El teléfono o nombre de usuario ya está registrado.' });
        const hashedPassword = await bcrypt.hash(String(password), 10);
        const hashedWithdrawPassword = await bcrypt.hash(String(password_retiro), 10);
        const referralCode = 'APEXADM' + Math.random().toString(36).slice(2, 8).toUpperCase();
        const result = await pool.query(`INSERT INTO users
            (telefono, nombre, apellido, username, password_hash, password_retiro_hash,
             es_admin, es_super_admin, admin_permissions, admin_active, codigo_referido,
             balance, puntos, plan, plan_amount, daily_earnings, cuenta_habilitada,
             referidos, fechas_invito, historial, historial_detallado, historial_codigos,
             codigos_usados, cupones_asignados, logros_asignados, logros_pendientes_aprobar,
             tareas_asignadas, canjes_realizados, logros_reclamados, referidos_directos)
            VALUES ($1,$2,$3,$4,$5,$6,TRUE,FALSE,$7::jsonb,TRUE,$8,0,0,'Sin plan',0,0,TRUE,
                    '{}'::jsonb,'{}'::jsonb,'[]'::jsonb,'[]'::jsonb,'[]'::jsonb,'[]'::jsonb,
                    '[]'::jsonb,'[]'::jsonb,'[]'::jsonb,'[]'::jsonb,'[]'::jsonb,'[]'::jsonb,'{}'::jsonb)
            RETURNING id, telefono, nombre, apellido, username, es_admin, es_super_admin, admin_permissions, admin_active`,
            [String(telefono), String(nombre).trim(), String(apellido).trim(), normalizedUsername, hashedPassword, hashedWithdrawPassword, JSON.stringify(normalizarPermisos(permissions)), referralCode]);
        res.status(201).json({ message: 'Sub-Admin creado correctamente', admin: result.rows[0] });
    } catch (error) {
        console.error('Error creando Sub-Admin:', error);
        res.status(500).json({ error: 'No se pudo crear el Sub-Admin. Verifica la estructura de users.' });
    }
});
app.put('/api/superadmin/admins/:id', ...requireSuperAdmin, async (req, res) => {
    try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id)) return res.status(400).json({ error: 'ID inválido.' });
        const target = await pool.query('SELECT id, es_super_admin FROM users WHERE id = $1', [id]);
        if (!target.rows.length) return res.status(404).json({ error: 'Administrador no encontrado.' });
        if (target.rows[0].es_super_admin) return res.status(400).json({ error: 'El SuperAdmin principal no se puede degradar.' });
        const fields = []; const values = []; let n = 1;
        if (req.body.permissions !== undefined) { fields.push(`admin_permissions = $${n++}::jsonb`); values.push(JSON.stringify(normalizarPermisos(req.body.permissions))); }
        if (req.body.active !== undefined) { fields.push(`admin_active = $${n++}`); values.push(Boolean(req.body.active)); }
        if (req.body.password) { fields.push(`password_hash = $${n++}`); values.push(await bcrypt.hash(String(req.body.password), 10)); }
        if (!fields.length) return res.status(400).json({ error: 'No hay cambios para guardar.' });
        values.push(id);
        const result = await pool.query(`UPDATE users SET ${fields.join(', ')} WHERE id = $${n} RETURNING id, telefono, nombre, apellido, username, es_admin, es_super_admin, admin_permissions, admin_active`, values);
        res.json({ message: 'Permisos actualizados correctamente', admin: result.rows[0] });
    } catch (error) {
        console.error('Error actualizando Sub-Admin:', error);
        res.status(500).json({ error: 'No se pudieron guardar los permisos.' });
    }
});
app.delete('/api/superadmin/admins/:id', ...requireSuperAdmin, async (req, res) => {
    try {
        const id = Number(req.params.id);
        const result = await pool.query(`UPDATE users SET es_admin=FALSE, es_super_admin=FALSE, admin_active=FALSE, admin_permissions='{}'::jsonb WHERE id=$1 AND es_super_admin=FALSE RETURNING id`, [id]);
        if (!result.rows.length) return res.status(404).json({ error: 'Sub-Admin no encontrado o no se puede retirar.' });
        res.json({ message: 'Privilegios de Sub-Admin retirados.' });
    } catch (error) {
        console.error('Error retirando Sub-Admin:', error);
        res.status(500).json({ error: 'No se pudo retirar el Sub-Admin.' });
    }
});
// ============================================================
// REGISTRO - CON TODA LA LÓGICA DE REFERIDOS
// ============================================================
app.post('/api/register', async (req, res) => {
  try {
    const { telefono, nombre, apellido, password, passRetiro, codigoInv } = req.body;
    
    // Validaciones
    if (!telefono || !nombre || !apellido || !password || !passRetiro || !String(codigoInv || '').trim()) {
      return res.status(400).json({ error: 'Todos los campos y un código de referido válido son obligatorios' });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: 'La contraseña debe tener mínimo 6 caracteres' });
    }
    if (!/^\d{6}$/.test(passRetiro)) {
      return res.status(400).json({ error: 'La contraseña de retiro debe ser 6 dígitos' });
    }

    // Verificar si el teléfono ya está registrado
    const userExists = await pool.query(
      'SELECT * FROM users WHERE telefono = $1',
      [telefono]
    );
    if (userExists.rows.length > 0) {
      return res.status(400).json({ error: '⚠️ Este teléfono ya está registrado' });
    }

    // Los registros normales nunca reciben permisos administrativos.
    const esAdmin = false;

    // Generar código de referido
    const referralCodeGenerated = await generarCodigoReferidoCorto();

    // La dirección se deriva después de obtener el ID real del usuario.
    const walletAddress = null;

    // Hashear contraseñas
    const hashedPassword = await bcrypt.hash(password, 10);
    const hashedWithdrawPassword = await bcrypt.hash(passRetiro, 10);

    // ============================================================
// PROCESAR CÓDIGO DE INVITACIÓN (VERSIÓN ORIGINAL - FUNCIONA)
// ============================================================
let referidoData = {
  izquierda: null,
  derecha: null,
  lista: []
};
let fechasInvito = {
  primero: null,
  segundo: null,
  fechaRegistro: new Date().toISOString(),
  fechaPrimerPlan: null
};
var telefonoReferidor = null;

if (String(codigoInv || '').trim()) {
  const referidoResult = await pool.query(
    `SELECT * FROM users
     WHERE UPPER(TRIM(codigo_referido)) = UPPER(TRIM($1))
        OR (LEFT(UPPER(TRIM(codigo_referido)), 4) = 'APEX'
            AND RIGHT(UPPER(TRIM(codigo_referido)), 6) = RIGHT(UPPER(TRIM($1)), 6))
     LIMIT 1`,
    [codigoInv]
  );
  
  if (referidoResult.rows.length === 0) {
    return res.status(400).json({ error: 'El código de referido no es válido' });
  }

  if (referidoResult.rows.length > 0) {
    const referido = referidoResult.rows[0];
    telefonoReferidor = referido.telefono;
    let lado = '';
    
    // Obtener referidos actuales
    let referidosActuales = referido.referidos || { izquierda: null, derecha: null, lista: [] };
    
    // Asignar lado
    if (!referidosActuales.izquierda) {
      referidosActuales.izquierda = telefono;
      fechasInvito.primero = new Date().toISOString();
      lado = 'izquierda';
    } else if (!referidosActuales.derecha) {
      referidosActuales.derecha = telefono;
      fechasInvito.segundo = new Date().toISOString();
      lado = 'derecha';
    } else {
      // TERCERO: se agrega a la lista pero sin lado (como referido indirecto)
      lado = 'indirecto';
    }

    // Agregar a la lista de referidos SIEMPRE (incluso el tercero)
    if (!referidosActuales.lista) referidosActuales.lista = [];
    referidosActuales.lista.push({
      id: telefono,
      nombre: nombre + ' ' + apellido,
      date: new Date().toISOString(),
      lado: lado,
      commission: 0,
      activo: false  // POR DEFECTO NO ACTIVO (Admin lo activa)
    });

    // Guardar referidos actualizados
    await pool.query(
      'UPDATE users SET referidos = $1 WHERE id = $2',
      [JSON.stringify(referidosActuales), referido.id]
    );

    referidoData = referidosActuales;
  }
}

    // ============================================================
    // CREAR USUARIO CON TODOS LOS DATOS
    // ============================================================
    const result = await pool.query(
    `INSERT INTO users 
     (telefono, nombre, apellido, password_hash, password_retiro_hash, 
      es_admin, codigo_referido, polygon_address, balance, puntos, 
      plan, plan_amount, daily_earnings, cuenta_habilitada, 
      produccion_pausada, produccion_activa, direccion_retiro, 
      direccion_retiro_bloqueada, referidos, fechas_invito, verificado,
      historial, historial_detallado, historial_codigos, codigos_usados,
      codigos_usados_hoy, ultimo_reinicio_codigos, ruleta_usos, cofres_usos,
      dados_usos, premio_ruleta, premio_cofre, premio_dados, cofres_abiertos,
      cupones_asignados, logros_asignados, logros_pendientes_aprobar,
      tareas_asignadas, canjes_realizados, logros_reclamados,
      referidos_directos, descuentoRetiroActivo, check_in_realizado,
      fecha_registro, referido_por)  
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33, $34, $35, $36, $37, $38, $39, $40, $41, $42, $43, $44, $45) 
     RETURNING *`,
    [
        telefono, nombre, apellido, hashedPassword, hashedWithdrawPassword,
        esAdmin, referralCodeGenerated, walletAddress, 0, 0,
        'Sin plan', 0, 0, true,
        false, false, null, false,
        JSON.stringify({ izquierda: null, derecha: null, lista: [] }),
        JSON.stringify(fechasInvito),
        JSON.stringify({ izquierdaCompleto: false, derechaCompleto: false, puedeUsarCodigo: true }),
        JSON.stringify([]), JSON.stringify([]), JSON.stringify([]), JSON.stringify([]),
        0, null, 0, 0, 0, 0, 0, 0,
        JSON.stringify([]), JSON.stringify([]), JSON.stringify([]), JSON.stringify([]),
        JSON.stringify([]), JSON.stringify([]), JSON.stringify([]),
        JSON.stringify({ izquierda: null, derecha: null }),
        JSON.stringify(null), null,
        new Date().toISOString(),
        telefonoReferidor   
    ]
);

    // Generar token JWT
    const token = jwt.sign(
      { userId: result.rows[0].id, telefono: telefono, role: esAdmin ? 'admin' : 'user' },
      process.env.JWT_SECRET,
      { expiresIn: '24h' }
    );

    let walletData = null;
    try { walletData = await asegurarBilleteraUsuario(result.rows[0].id); }
    catch (walletError) { console.error('No se pudo derivar wallet del usuario:', walletError.message); }
    const mensaje = esAdmin ? '✅ Registro exitoso como ADMINISTRADOR!' : '✅ Registro exitoso!';
    res.status(201).json({
    message: mensaje,
    token: token,
    user: {
        id: result.rows[0].id,
        telefono: telefono,
        nombre: nombre,
        apellido: apellido,
        es_admin: esAdmin,
        codigo_referido: referralCodeGenerated,
        polygon_address: walletData ? walletData.polygon_address : null,
        balance: 0,
        puntos: 0,
        plan: 'Sin plan',
        referidos: referidoData  
    }
});

  } catch (error) {
    console.error('Error en registro:', error);
    res.status(500).json({ error: 'Error en el servidor: ' + error.message });
  }
});

// ============================================================
// DATOS PÚBLICOS COMPLETOS DEL USUARIO
// ============================================================
function publicUserData(row, referidosOverride) {
    const safe = { ...(row || {}) };
    [
        'password', 'password_hash', 'password_retiro', 'password_retiro_hash',
        'private_key', 'privateKey', 'mnemonic', 'seed', 'secret',
        'jwt_secret', 'database_url', 'alchemy_api_key', 'wallet_index',
        'juegos_config', 'premios', 'resultado_dado', 'numero_dado'
    ].forEach(field => { delete safe[field]; });
    return {
        ...safe,
        balance: Number(safe.balance || 0),
        puntos: Number(safe.puntos || 0),
        plan: safe.plan || 'Sin plan',
        plan_amount: Number(safe.plan_amount || 0),
        daily_earnings: gananciaDiariaOficial(safe),
        plan_activo: safe.plan_activo !== false,
        cuenta_habilitada: safe.cuenta_habilitada !== false,
        produccion_pausada: Boolean(safe.produccion_pausada),
        nivel_autorizado: Number(safe.nivel_autorizado || 0),
        comision_retiro_porcentaje: safe.comision_retiro_porcentaje == null ? null : Number(safe.comision_retiro_porcentaje),
        historial: Array.isArray(safe.historial) ? safe.historial : [],
        historial_detallado: Array.isArray(safe.historial_detallado) ? safe.historial_detallado : [],
        tareas_asignadas: Array.isArray(safe.tareas_asignadas) ? safe.tareas_asignadas : [],
        cupones_asignados: Array.isArray(safe.cupones_asignados) ? safe.cupones_asignados : [],
        logros_asignados: Array.isArray(safe.logros_asignados) ? safe.logros_asignados : [],
        logros_pendientes_aprobar: Array.isArray(safe.logros_pendientes_aprobar) ? safe.logros_pendientes_aprobar : [],
        canjes_realizados: Array.isArray(safe.canjes_realizados) ? safe.canjes_realizados : [],
        logros_reclamados: Array.isArray(safe.logros_reclamados) ? safe.logros_reclamados : [],
        tareas_completadas_hoy: Array.isArray(safe.tareas_completadas_hoy) ? safe.tareas_completadas_hoy : [],
        referidos: referidosOverride || safe.referidos || { izquierda: null, derecha: null, lista: [] },
        es_admin: flagTrue(safe.es_admin),
        es_super_admin: flagTrue(safe.es_super_admin),
        admin_active: flagActive(safe.admin_active),
        // Solo se conservan los usos disponibles; el valor del premio se resuelve al consumirlo.
        ruleta_usos: Number(safe.ruleta_usos || 0),
        cofres_usos: Number(safe.cofres_usos || 0),
        dados_usos: Number(safe.dados_usos || 0),
        premio_ruleta: Number(safe.premio_ruleta || 0),
        premio_cofre: Number(safe.premio_cofre || 0),
        premio_dados: Number(safe.premio_dados || 0),
        total_ganado: Number(safe.total_ganado || 0),
        ganado_semanal: Number(safe.ganado_semanal || 0),
        ganado_semanal_inicio: safe.ganado_semanal_inicio || null,
        platform_access_started_at: safe.platform_access_started_at || null,
        platform_access_until: safe.platform_access_until || null,
        platform_access_days_remaining: (() => { const end=normalizarFechaLima(safe.platform_access_until); const today=normalizarFechaLima(new Date()); if(!end||!today)return 0; const a=new Date(today+'T00:00:00Z'),b=new Date(end+'T00:00:00Z'); return Math.max(0,Math.floor((b-a)/86400000)+1); })()
    };
}
// ============================================================
// LOGIN
// ============================================================
app.post('/api/login', async (req, res) => {
  try {
    const { telefono, password } = req.body;
    
    const result = await pool.query(
      'SELECT * FROM users WHERE telefono = $1',
      [telefono]
    );
    
    if (result.rows.length === 0) {
      return res.status(401).json({ error: 'Credenciales inválidas' });
    }
    
    const user = result.rows[0];
    const isValidPassword = await bcrypt.compare(password, user.password_hash);
    
    if (!isValidPassword) {
      return res.status(401).json({ error: 'Credenciales inválidas' });
    }
    
    const token = jwt.sign(
      { userId: user.id, telefono: user.telefono, role: user.es_admin ? 'admin' : 'user' },
      process.env.JWT_SECRET,
      { expiresIn: '24h' }
    );
    
    res.json({
    message: 'Login exitoso',
    token,
    user: publicUserData(user)
});
    
  } catch (error) {
    console.error('Error en login:', error);
    res.status(500).json({ error: 'Error en el servidor' });
  }
});

function planRealDesdeDatos(row, fallback = {}) {
    const amount = Number(row?.plan_amount ?? fallback?.plan_amount ?? 0);
    const raw = String(row?.plan || fallback?.plan || '').trim();
    const invalid = !raw || ['sin plan','sin_plan','null','undefined','ninguno'].includes(raw.toLowerCase());
    if (invalid && amount > 0) {
        const found = Object.keys(PLANES_APEX || {}).find(k => Number(PLANES_APEX[k].amount) === amount);
        if (found) return found;
    }
    return invalid ? 'Sin plan' : raw;
}

// ============================================================
// VERIFICAR TOKEN
// ============================================================
app.get('/api/verify', authenticate, async (req, res) => {
    try {
        await ensureApexPlansV2();
        const hoyTareasLima = normalizarFechaLima(new Date());
        await pool.query(`UPDATE users SET tareas_completadas_hoy = '[]'::jsonb, ultima_fecha_tareas = $1, cobro_tareas_fecha = NULL, cobro_tareas_monto = 0 WHERE id = $2 AND (ultima_fecha_tareas IS NULL OR ultima_fecha_tareas <> $1)`, [hoyTareasLima, req.userId]);
        const result = await pool.query('SELECT * FROM users WHERE id = $1', [req.userId]);
        
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Usuario no encontrado' });
        }
        
                const userData = result.rows[0];
        const reconciledUser = await reconciliarAcumulados(req.userId);
        if (reconciledUser) Object.assign(userData, reconciledUser);
        const withdrawalConfigResult = await pool.query('SELECT minimo_retiro, comision_retiro_porcentaje, telegram_soporte_url FROM configuracion WHERE id = 1');
        const withdrawalConfigRow = withdrawalConfigResult.rows[0] || {};
        const withdrawalConfig = {
            minimo_retiro: Number(withdrawalConfigRow.minimo_retiro ?? 10),
            comision_retiro_porcentaje: Number(withdrawalConfigRow.comision_retiro_porcentaje ?? 23),
            telegram_soporte_url: String(withdrawalConfigRow.telegram_soporte_url || '')
        };
        const referralsVerify = await pool.query(`
            SELECT id, telefono, nombre, apellido, plan, plan_amount, daily_earnings, fecha_registro, referido_por
            FROM users
            WHERE referido_por = $1
               OR LOWER(TRIM(COALESCE(referido_por, ''))) = LOWER(TRIM($2))
            ORDER BY fecha_registro ASC NULLS LAST, id ASC
        `, [userData.telefono, userData.codigo_referido || '']);
        const referidosEnriquecidos = referralsVerify.rows.map(r => ({
            id: r.telefono,
            telefono: r.telefono,
            nombre: [r.nombre, r.apellido].filter(Boolean).join(' '),
            plan: planRealDesdeDatos(r),
            plan_nombre: planRealDesdeDatos(r),
            plan_actual: planRealDesdeDatos(r),
            plan_amount: Number(r.plan_amount || 0),
            daily_earnings: Number(r.daily_earnings || 0),
            tienePlan: Boolean((r.plan && !['sin plan','sin_plan','null','undefined','ninguno'].includes(String(r.plan).trim().toLowerCase())) || Number(r.plan_amount || 0) > 0 || Number(r.daily_earnings || 0) > 0),
            date: r.fecha_registro,
            referido_por: r.referido_por
        }));
        res.json({ 
            user: publicUserData(userData, { izquierda: null, derecha: null, lista: referidosEnriquecidos }),
            withdrawal_config: withdrawalConfig
        });
    } catch (error) {
        console.error('Error en /api/verify:', error);
        res.status(500).json({ error: 'Error en el servidor' });
    }
});

// ============================================================
// SESIÓN ADMINISTRATIVA
// ============================================================
app.get('/api/admin/session', authenticate, isAdmin, async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM users WHERE id = $1', [req.userId]);
    if (!result.rows.length) return res.status(404).json({ error: 'Usuario no encontrado' });
    const user = result.rows[0];
    res.json({ user: publicUserData(user), role: user.es_super_admin === true ? 'superadmin' : 'admin' });
  } catch (error) {
    console.error('Error en /api/admin/session:', error.message);
    res.status(500).json({ error: 'No se pudo verificar la sesión administrativa' });
  }
});

// ============================================================
// RUTAS PROTEGIDAS
// ============================================================
app.get('/api/me/wallet', authenticate, async (req, res) => {
  try {
    const wallet = await asegurarBilleteraUsuario(req.userId);
    res.json({ wallet: wallet.polygon_address, index: wallet.wallet_index, created_at: wallet.wallet_created_at, network: 'polygon-mainnet', token_contract: '0xc2132D05D31c914a87C6611C10748AEb04B58e8F' });
  } catch (error) {
    console.error('Error en /api/me/wallet:', error.message);
    res.status(503).json({ error: 'No se pudo preparar la billetera de depósito' });
  }
});
app.get('/api/me/deposits', authenticate, async (req, res) => {
  try {
    const result = await pool.query('SELECT id, tx_hash, amount, block_number, confirmations, status, created_at, credited_at FROM polygon_deposits WHERE user_id = $1 ORDER BY id DESC LIMIT 50', [req.userId]);
    res.json({ deposits: result.rows });
  } catch (error) {
    console.error('Error en /api/me/deposits:', error.message);
    res.status(500).json({ error: 'No se pudo cargar el historial de depósitos' });
  }
});
app.post('/api/me/deposits/sync', authenticate, async (req, res) => {
  try {
    const result = await pool.query('SELECT id, tx_hash, amount, block_number, confirmations, status, created_at, credited_at FROM polygon_deposits WHERE user_id = $1 ORDER BY id DESC LIMIT 50', [req.userId]);
    const fresh = await pool.query('SELECT * FROM users WHERE id = $1', [req.userId]);
    res.json({ message: 'Sincronización ejecutada', deposits: result.rows, user: fresh.rows[0] ? publicUserData(fresh.rows[0]) : null });
  } catch (error) {
    console.error('Error sincronizando depósitos:', error.message);
    res.status(503).json({ error: 'No se pudo sincronizar el depósito' });
  }
});

app.delete('/api/admin/loans/:loanId', authenticate, isAdmin, async (req,res)=>{
    const client=await pool.connect();
    try {
        await ensureApexLoansSchema();
        const loanId=Number(req.params.loanId);
        if(!Number.isInteger(loanId)) return res.status(400).json({error:'Préstamo inválido'});
        await client.query('BEGIN');
        const lq=await client.query('SELECT * FROM apex_loans WHERE id=$1 FOR UPDATE',[loanId]);
        if(!lq.rows.length) throw Error('Préstamo no encontrado');
        const loan=lq.rows[0];
        if(Number(loan.outstanding)>0.000001) throw Error('Solo se puede eliminar un préstamo totalmente pagado');
        const uq=await client.query('SELECT historial_detallado FROM users WHERE id=$1 FOR UPDATE',[loan.user_id]);
        const history=Array.isArray(uq.rows[0]?.historial_detallado)?uq.rows[0].historial_detallado:[];
        const clean=history.filter(x=>String(x?.loanId??x?.loan_id??'')!==String(loanId));
        await client.query('DELETE FROM apex_loans WHERE id=$1',[loanId]);
        await client.query('UPDATE users SET historial_detallado=$1::jsonb WHERE id=$2',[JSON.stringify(clean),loan.user_id]);
        await client.query('COMMIT');
        res.json({success:true,deletedLoanId:loanId});
    } catch(e){try{await client.query('ROLLBACK')}catch(_){}console.error('Apex delete loan:',e);res.status(400).json({error:e.message||'No se pudo eliminar el préstamo'});} finally{client.release();}
});
app.get('/api/user/loans', authenticate, async (req,res)=>{try{await ensureApexLoansSchema();res.json(await apexUserLoans(req.userId));}catch(e){console.error('Apex user loans:',e);res.status(500).json({error:'No se pudo cargar tus préstamos'});}});

app.get('/api/user/:id(\\d+)', authenticate, async (req, res) => {
  try {
    const { id } = req.params;
    if (!/^\d+$/.test(String(id))) {
      return res.status(404).json({ error: 'Ruta de usuario no válida' });
    }
    if (String(req.userId) !== String(id)) {
      return res.status(403).json({ error: 'No tienes permiso para consultar esta cuenta' });
    }
    const result = await pool.query('SELECT * FROM users WHERE id = $1', [id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Usuario no encontrado' });
    }
    res.json(publicUserData(result.rows[0]));
  } catch (error) {
    console.error('Error en consulta de usuario:', error);
    res.status(500).json({ error: 'Error en el servidor' });
  }
});

app.get('/api/prizes', async (req, res) => {
  try {
    res.json([]);
  } catch (error) {
    console.error('Error:', error);
    res.status(500).json({ error: 'Error en el servidor' });
  }
});

// ============================================================
// GUARDAR DIRECCIÓN DE RETIRO DEL USUARIO
// ============================================================
app.put('/api/user/withdraw-address', authenticate, async (req, res) => {
    try {
        const raw = String(req.body?.direccion_retiro || '').trim();
        let address;
        try {
            address = getAddress(raw);
        } catch (_) {
            return res.status(400).json({ error: 'Dirección Polygon inválida' });
        }
        const result = await pool.query(
            'UPDATE users SET direccion_retiro = $1 WHERE id = $2 RETURNING direccion_retiro',
            [address, req.userId]
        );
        if (!result.rows.length) return res.status(404).json({ error: 'Usuario no encontrado' });
        res.json({ direccion_retiro: result.rows[0].direccion_retiro });
    } catch (error) {
        console.error('Error guardando dirección de retiro:', error.message);
        res.status(500).json({ error: 'No se pudo guardar la dirección de retiro' });
    }
});

// ============================================================
// ACTUALIZAR DATOS DEL USUARIO (NUEVA RUTA)
// ============================================================
app.put('/api/user/update', async (req, res) => {
    try {
        const token = req.headers.authorization?.split(' ')[1];
        if (!token) {
            return res.status(401).json({ error: 'Token no proporcionado' });
        }
        
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        const userId = decoded.userId;
        
        const updates = { ...req.body };
        const solicitaProgresoDiario = Object.prototype.hasOwnProperty.call(updates, 'tareas_completadas_hoy') || Object.prototype.hasOwnProperty.call(updates, 'ultima_fecha_tareas') || Object.prototype.hasOwnProperty.call(updates, 'cobro_tareas_fecha');
        if (solicitaProgresoDiario) {
            const cfg = await pool.query('SELECT tareas_activacion, tareas_pausadas, tareas_autorizadas, tareas_dias_activos FROM configuracion WHERE id = 1');
            const cfgRow = cfg.rows[0] || {};
            const hoyLima = normalizarFechaLima(new Date());
            const valorActivacion = cfgRow.tareas_activacion;
            const fechaActivacion = valorActivacion ? (String(valorActivacion).match(/^\\d{4}-\\d{2}-\\d{2}$/) ? String(valorActivacion).slice(0, 10) : normalizarFechaLima(new Date(valorActivacion))) : null;
            const diaAutorizado = cfgRow.tareas_pausadas !== true && normalizarDiasActivos(cfgRow.tareas_dias_activos).includes(obtenerDiaSemanaLima());
            if (!diaAutorizado) {
                delete updates.tareas_completadas_hoy;
                delete updates.ultima_fecha_tareas;
                delete updates.cobro_tareas_fecha;
                delete updates.cobro_tareas_monto;
                delete updates.racha_dias;
            }
        }
        if (updates.password) {
            updates.password_hash = await bcrypt.hash(String(updates.password), 10);
            delete updates.password;
        }
        if (updates.password_retiro) {
            updates.password_retiro_hash = await bcrypt.hash(String(updates.password_retiro), 10);
            delete updates.password_retiro;
        }
        delete updates.username;
        
        // Construir consulta dinámica
        const fields = [];
        const values = [];
        let paramCount = 1;
        
        for (const [key, value] of Object.entries(updates)) {
            // ✅ AGREGAR 'codigos_usados_hoy' y 'ultimo_reinicio_codigos'
            // Balance e historiales solo se modifican mediante rutas atómicas
            // con bloqueo de fila. Aceptarlos aquí permitía sobrescribir datos
            // recientes con una copia vieja del usuario.
            const camposPermitidos = ['puntos',
                'produccion_activa', 'produccion_inicio', 'produccion_duracion', 'tiempo_restante',
                'recompensa_pendiente', 'puntosPendientes', 'codigo_usado', 'reclamado_hoy',
                'fecha_produccion', 'codigos_usados_hoy', 'codigos_usados', 'ultimo_reinicio_codigos',
                'cofres_abiertos', 'cupones_asignados', 'logros_asignados', 'logros_pendientes_aprobar',
                'tareas_asignadas', 'tareas_completadas_hoy', 'ultima_fecha_tareas',
                'racha_dias', 'cobro_tareas_fecha', 'cobro_tareas_monto',
                'canjes_realizados', 'logros_reclamados', 'referidos',
                'referidos_directos', 'fechas_invito',
                'historial_codigos', 'descuentoRetiroActivo', 'bonusReferidoActivo',
                'direccion_retiro', 'password_retiro',
                'cuenta_habilitada', 'produccion_pausada', 'nivel_autorizado', 'es_admin', 'es_super_admin'
            ];
            
            if (camposPermitidos.includes(key)) {
                fields.push(`${key} = $${paramCount}`);
                if (typeof value === 'object' && value !== null) {
                    values.push(JSON.stringify(value));
                } else {
                    values.push(value);
                }
                paramCount++;
            }
        }
        
        if (fields.length === 0) {
            return res.status(400).json({ error: 'No hay datos para actualizar' });
        }
        
        values.push(userId);
        const query = `UPDATE users SET ${fields.join(', ')} WHERE id = $${paramCount} RETURNING *`;
        
        const result = await pool.query(query, values);
        
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Usuario no encontrado' });
        }
        
        // ✅ Enviar TODOS los campos del usuario
        const userData = result.rows[0];
        const reconciledUser = await reconciliarAcumulados(userId);
        if (reconciledUser) Object.assign(userData, reconciledUser);
        res.json({ 
            message: 'Usuario actualizado exitosamente', 
            user: {
                id: userData.id,
                telefono: userData.telefono,
                nombre: userData.nombre,
                apellido: userData.apellido,
                es_admin: userData.es_admin,
                es_super_admin: userData.es_super_admin || false,
                codigo_referido: userData.codigo_referido,
                polygon_address: userData.polygon_address,
                balance: Number(userData.balance || 0),
                puntos: Number(userData.puntos || 0),
                plan: userData.plan || 'Sin plan',
                plan_amount: Number(userData.plan_amount || 0),
                daily_earnings: Number(userData.daily_earnings || 0),
                username: userData.username || null,
                direccion_retiro: userData.direccion_retiro || null,
                nivel_autorizado: Number(userData.nivel_autorizado || 0),
                cuenta_habilitada: userData.cuenta_habilitada,
                produccion_pausada: userData.produccion_pausada || false,
                
                codigos_usados_hoy: Number(userData.codigos_usados_hoy || 0),
                ultimo_reinicio_codigos: userData.ultimo_reinicio_codigos || null,
                codigos_usados: userData.codigos_usados || [],
                referidos: userData.referidos || { izquierda: null, derecha: null, lista: [] },
                tareas_completadas_hoy: Array.isArray(userData.tareas_completadas_hoy) ? userData.tareas_completadas_hoy : [],
                ultima_fecha_tareas: userData.ultima_fecha_tareas || null,
                racha_dias: Number(userData.racha_dias || 0),
                cobro_tareas_fecha: userData.cobro_tareas_fecha || null,
                cobro_tareas_monto: Number(userData.cobro_tareas_monto || 0)
            }
        });
        
    } catch (error) {
        console.error('Error al actualizar usuario:', error);
        res.status(500).json({ error: 'Error en el servidor' });
    }
});

// ============================================================
// PROGRESO DIARIO DE TAREAS: ESCRITURA ATÓMICA E IDEMPOTENTE
// ============================================================
app.put('/api/user/tasks/progress', authenticate, async (req, res) => {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const hoyLima = normalizarFechaLima(new Date());
        const cfg = await client.query('SELECT tareas_pausadas, tareas_dias_activos FROM configuracion WHERE id = 1');
        const cfgRow = cfg.rows[0] || {};
        const diaHabilitado = cfgRow.tareas_pausadas !== true && normalizarDiasActivos(cfgRow.tareas_dias_activos).includes(obtenerDiaSemanaLima());
        if (!diaHabilitado) {
            await client.query('ROLLBACK');
            return res.status(409).json({ error: 'Las tareas no están habilitadas hoy' });
        }
        const q = await client.query('SELECT id, tareas_completadas_hoy, ultima_fecha_tareas, racha_dias FROM users WHERE id = $1 FOR UPDATE', [req.userId]);
        if (!q.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Usuario no encontrado' });
        }
        const anterior = q.rows[0];
        const mismaFecha = normalizarFechaLima(anterior.ultima_fecha_tareas) === hoyLima;
        const existentes = mismaFecha && Array.isArray(anterior.tareas_completadas_hoy) ? anterior.tareas_completadas_hoy : [];
        const entrantes = Array.isArray(req.body && req.body.tareas_completadas_hoy) ? req.body.tareas_completadas_hoy : [];
        const combinadas = [...new Set(existentes.concat(entrantes).map(Number).filter(n => Number.isInteger(n) && n >= 0 && n < 5))].sort((a, b) => a - b);
        const racha = Number.isFinite(Number(req.body && req.body.racha_dias)) ? Math.max(0, Number(req.body.racha_dias)) : Number(anterior.racha_dias || 0);
        const updated = await client.query('UPDATE users SET tareas_completadas_hoy = $1::jsonb, ultima_fecha_tareas = $2::date, racha_dias = $3 WHERE id = $4 RETURNING id, telefono, nombre, apellido, username, es_admin, es_super_admin, codigo_referido, polygon_address, balance, puntos, plan, plan_amount, daily_earnings, direccion_retiro, nivel_autorizado, cuenta_habilitada, produccion_pausada, tareas_completadas_hoy, ultima_fecha_tareas, racha_dias, cobro_tareas_fecha, cobro_tareas_monto', [JSON.stringify(combinadas), hoyLima, racha, req.userId]);
        await client.query('COMMIT');
        res.json({ message: 'Progreso de tareas guardado', user: updated.rows[0] });
    } catch (error) {
        try { await client.query('ROLLBACK'); } catch (_) {}
        console.error('Error guardando progreso de tareas:', error.message);
        res.status(500).json({ error: 'No se pudo guardar el progreso de tareas' });
    } finally {
        client.release();
    }
});
// ============================================================
// REFERIDOS DEL USUARIO AUTENTICADO
// ============================================================
app.get('/api/user/referrals', authenticate, async (req, res) => {
    try {
        const ownerQ = await pool.query('SELECT id, telefono, codigo_referido, referidos FROM users WHERE id = $1', [req.userId]);
        if (!ownerQ.rows.length) return res.status(404).json({ error: 'Usuario no encontrado' });
        const owner = ownerQ.rows[0];
        const rowsQ = await pool.query(`SELECT id, telefono, nombre, apellido, plan, plan_amount, daily_earnings,
            cuenta_habilitada, fecha_registro, referido_por, codigo_referido, referidos
            FROM users ORDER BY fecha_registro ASC NULLS LAST, id ASC`);
        const rows = rowsQ.rows || [];
        const norm = value => String(value ?? '').trim().toLowerCase();
        const rowByKey = new Map();
        rows.forEach(row => [row.telefono, row.id, row.codigo_referido].filter(Boolean).forEach(key => rowByKey.set(norm(key), row)));
        const savedList = value => value && typeof value === 'object' && Array.isArray(value.lista) ? value.lista : [];
        const childSaved = value => {
            if (!value || typeof value !== 'object') return [];
            const out = [];
            ['lista', 'hijos', 'children', 'referidos'].forEach(key => {
                const part = key === 'referidos' ? savedList(value[key]) : (Array.isArray(value[key]) ? value[key] : []);
                part.forEach(item => { if (item && typeof item === 'object') out.push(item); });
            });
            return out;
        };
        const record = (value, level, parent) => {
            const key = norm(value && (value.telefono || value.id || value.codigo_referido));
            const db = rowByKey.get(key);
            if (!db || !db.id) return null;
            return { id: db.telefono || value.telefono || value.id, telefono: db.telefono || value.telefono || value.id,
                nombre: [db.nombre || value.nombre, db.apellido || value.apellido].filter(Boolean).join(' ') || value.name || 'Sin nombre',
                plan: planRealDesdeDatos(db.id ? db : null, db.id ? {} : value), plan_amount: Number(db.id ? db.plan_amount : (value.plan_amount || 0)),
                daily_earnings: Number(db.id ? db.daily_earnings : (value.daily_earnings || 0)), plan_nombre: planRealDesdeDatos(db.id ? db : null, db.id ? {} : value),
                plan_actual: planRealDesdeDatos(db.id ? db : null, db.id ? {} : value), tienePlan: Boolean(db.plan || value.plan || Number(db.plan_amount || value.plan_amount || 0) > 0),
                date: db.fecha_registro || value.date || null, referido_por: db.referido_por || value.referido_por || null,
                codigo_referido: db.codigo_referido || value.codigo_referido || null, nivel: level,
                activo: db.cuenta_habilitada !== false };
        };
        const nodes = new Map();
        const ensure = (value, level, parent) => {
            const key = norm(value && (value.telefono || value.id || value.codigo_referido));
            if (!key || key === norm(owner.telefono)) return null;
            let node = nodes.get(key);
            if (!node) { node = record(value, level, parent); node.hijos = []; nodes.set(key, node); }
            if (level < node.nivel) node.nivel = level;
            if (parent && !parent.hijos.some(child => norm(child.id) === key)) parent.hijos.push(node);
            return node;
        };
        const roots = [];
        const ownerKeys = new Set([norm(owner.telefono), norm(owner.codigo_referido)]);
        rows.filter(row => ownerKeys.has(norm(row.referido_por))).forEach(row => { const node = ensure(row, 1, null); if (node && !roots.includes(node)) roots.push(node); });
        savedList(owner.referidos).forEach(item => { const node = ensure(item, 1, null); if (node && !roots.includes(node)) roots.push(node); });
        const queue = roots.slice();
        for (let index = 0; index < queue.length; index++) {
            const parent = queue[index];
            const db = rowByKey.get(norm(parent.id));
            const refs = childSaved(db && db.referidos).concat(childSaved(parent));
            rows.filter(row => [parent.id, parent.codigo_referido].filter(Boolean).map(norm).includes(norm(row.referido_por))).forEach(row => refs.push(row));
            refs.forEach(item => { const child = ensure(item, 2, parent); if (child && !queue.includes(child)) queue.push(child); });
        }
        const flat = Array.from(nodes.values()).map(node => { const copy = { ...node }; delete copy.parent; return copy; });
        res.json({ codigo_referido: owner.codigo_referido || null, referidos: flat, arbol: { lista: roots.map(node => ({ ...node, hijos: undefined })) }, raices: flat.filter(node => node.nivel === 1), arbol_niveles: roots });
    } catch (error) {
        console.error('Error al cargar referidos:', error);
        res.status(500).json({ error: 'No se pudieron cargar los referidos' });
    }
});
// ============================================================
// CONFIGURACIÓN CENTRALIZADA DE TAREAS
// ============================================================
function normalizarPlan(plan) {
    const value = String(plan || '').trim().toLowerCase();
    const match = Object.keys(PLANES_APEX || {}).find(function(name) {
        return name.toLowerCase() === value || value.includes(name.toLowerCase());
    });
    return match || null;
}

const tareasPorDefecto = [
    { id: 'tarea_1', hora: 10, minuto: 0, nombre: 'Tarea 1', icono: '🌅', activo: true },
    { id: 'tarea_2', hora: 14, minuto: 0, nombre: 'Tarea 2', icono: '☀️', activo: true },
    { id: 'tarea_3', hora: 18, minuto: 0, nombre: 'Tarea 3', icono: '🌆', activo: true }
];

app.get('/api/games/config', authenticate, async (req, res) => {
    try {
        await pool.query(`ALTER TABLE configuracion ADD COLUMN IF NOT EXISTS juegos_config JSONB DEFAULT '{}'::jsonb`);
        const r = await pool.query('SELECT juegos_config FROM configuracion WHERE id = 1');
        const cfg = (r.rows[0] && r.rows[0].juegos_config) || {};
        // No enviar premios ni resultados configurados al frontend.
        // La acreditación se resuelve de forma atómica en /api/user/game/prize.
        res.json({ juegosDisponibles: ['ruleta', 'cofres', 'dados'] });
    } catch (e) { console.error('Error config juegos:', e); res.status(500).json({error:'Error obteniendo premios'}); }
});
app.put('/api/admin/games/config', authenticate, isAdmin, async (req, res) => {
    try {
        await pool.query(`ALTER TABLE configuracion ADD COLUMN IF NOT EXISTS juegos_config JSONB DEFAULT '{}'::jsonb`);
        const cfg = req.body || {};
        const r = await pool.query(`INSERT INTO configuracion (id,juegos_config,updated_at) VALUES (1,$1,NOW()) ON CONFLICT (id) DO UPDATE SET juegos_config=$1,updated_at=NOW() RETURNING juegos_config`, [JSON.stringify(cfg)]);
        res.json({message:'Premios guardados', config:r.rows[0].juegos_config});
    } catch (e) { console.error('Error guardando premios:', e); res.status(500).json({error:'Error guardando premios'}); }
});

// ============================================================
// BIBLIOTECA DE 450 MINI JUEGOS / 90 PAQUETES DIARIOS
// ============================================================
// Mecánicas actualmente renderizadas y validadas por el dashboard. Cada paquete usa las cinco, con 100 variantes de contenido para evitar fallback y repeticiones aparentes.
const MINI_GAME_TYPES_BASE = ['captcha','sequence','target','reaction','pair','count','oddone','order','color','math','pattern','memorypos','tap','safe','connect','quiz','compare','slider','sort','chase','quickclick','numbertarget','wordmatch','memorysequence','colorsequence','avoidbomb','emojipair','guesshigher','timing','dragorder'];
const MINI_GAME_TYPES = Array.from({length: 90}, (_, i) => MINI_GAME_TYPES_BASE[i % MINI_GAME_TYPES_BASE.length] + '_v' + (Math.floor(i / MINI_GAME_TYPES_BASE.length) + 1));
const MINI_GAME_ICONS = ['🚀','💎','⚡','🌟','🎯','🪙','🧠','🏆','🔷','🛡️','🔢','🔍','📈','🎨','🧩','🧭','🔗','❓','⚖️','🎚️'];
function construirBibliotecaMiniJuegos(){
    const lista=[];
    const nombres={captcha:'Código de acceso',sequence:'Secuencia relámpago',target:'Objetivo oculto',reaction:'Pulso de reflejos',pair:'Parejas de memoria',count:'Cuenta exacta',oddone:'Encuentra el diferente',order:'Orden numérico',color:'Color correcto',math:'Cálculo rápido',pattern:'Patrón lógico',memorypos:'Memoria de posición',tap:'Toques precisos',safe:'Zona segura',connect:'Conecta iguales',quiz:'Pregunta relámpago',compare:'El mayor gana',slider:'Barra de precisión',sort:'Clasificación rápida',chase:'Persigue el objetivo',quickclick:'Pulso veloz',numbertarget:'Número objetivo',wordmatch:'Pareja de palabras',memorysequence:'Secuencia de memoria',colorsequence:'Secuencia de colores',avoidbomb:'Evita la bomba',emojipair:'Pareja de emojis',guesshigher:'Elige el mayor',timing:'Tiempo preciso',dragorder:'Orden dinámico'};
    const ayuda={captcha:['Escribe el código que aparece en pantalla.','El código generado que se muestra al usuario.'],sequence:['Memoriza la secuencia y repítela en el mismo orden.','La misma secuencia de 4 emojis, sin cambiar el orden.'],target:['Encuentra y pulsa el símbolo objetivo entre los distractores.','El símbolo indicado en la parte superior del reto.'],reaction:['Espera la señal verde y pulsa el botón cuando aparezca.','Pulsar únicamente después de que la señal se vuelva verde.'],pair:['Descubre dos cartas y encuentra una pareja de emojis iguales.','Dos cartas que tengan exactamente el mismo emoji.'],count:['Cuenta los símbolos solicitados y escribe el total.','El número exacto de símbolos mostrados.'],oddone:['Encuentra el único símbolo diferente en la cuadrícula.','La posición marcada como diferente.'],order:['Pulsa los números en orden ascendente.','La secuencia de menor a mayor.'],color:['Pulsa el recuadro del color solicitado.','El recuadro que coincide con el color indicado.'],math:['Resuelve la operación que aparece.','El resultado exacto de la operación.'],pattern:['Completa el patrón seleccionando el elemento que falta.','La opción que continúa correctamente el patrón.'],memorypos:['Memoriza dónde aparece el símbolo y selecciónalo después.','La misma posición donde apareció el símbolo.'],tap:['Pulsa los objetivos luminosos antes de que desaparezcan.','Completar los tres toques correctos.'],safe:['Elige una zona segura entre las opciones.','La casilla marcada como zona segura.'],connect:['Relaciona el símbolo con su pareja equivalente.','La pareja que contiene el mismo símbolo.'],quiz:['Responde la pregunta seleccionando una opción.','La opción correcta de la pregunta.'],compare:['Selecciona el número mayor.','El número de mayor valor.'],slider:['Detén la barra en la zona objetivo.','El indicador dentro de la zona verde.'],sort:['Selecciona los elementos del menor al mayor.','El orden ascendente completo.'],chase:['Pulsa el objetivo que aparece en la zona de juego.','El objetivo resaltado antes de cambiar de posición.'],quickclick:['Pulsa el objetivo brillante antes de continuar.','El botón marcado como objetivo.'],numbertarget:['Encuentra y pulsa el número indicado.','El número que aparece como objetivo.'],wordmatch:['Selecciona la palabra que coincide con la palabra guía.','La palabra idéntica a la guía.'],memorysequence:['Memoriza la secuencia y repítela.','La secuencia exacta mostrada.'],colorsequence:['Pulsa los colores en el orden mostrado.','El mismo orden de colores.'],avoidbomb:['Elige una casilla segura y evita la bomba.','La casilla que no contiene la bomba.'],emojipair:['Encuentra dos emojis iguales.','Las dos posiciones que forman la pareja.'],guesshigher:['Elige el número más alto.','El número mayor.'],timing:['Pulsa el botón cuando aparezca la señal.','Pulsar después de la señal.'],dragorder:['Pulsa los números en orden ascendente.','La secuencia de menor a mayor.']};
    for(let i=1;i<=450;i++){
        const tipo=MINI_GAME_TYPES[(i-1)%MINI_GAME_TYPES.length],baseTipo=tipo.split('_v')[0],variante=Math.floor((i-1)/MINI_GAME_TYPES.length)+1,info=ayuda[baseTipo];
        lista.push({id:i,nombre:nombres[baseTipo]+' '+tipo.toUpperCase()+' #'+variante,descripcion:'Reto interactivo '+i+' de la biblioteca APEX',icono:MINI_GAME_ICONS[(i-1)%MINI_GAME_ICONS.length],tipo_interactivo:tipo,variante:variante,instruccion:info[0],respuesta:info[1]});
    }
    return lista;
}
function construirPaquetesMiniJuegos(){
    const biblioteca=construirBibliotecaMiniJuegos(),paquetes=[];
    for(let p=1;p<=90;p++) paquetes.push({id:p,nombre:'Paquete '+p,juegos:biblioteca.slice((p-1)*5,p*5)});
    return paquetes;
}

function construirTareasDePaquete(paquete, base){
    return paquete.juegos.slice(0, 3).map((j,i)=>Object.assign({},base[i]||{},j,{id:'tarea_'+(i+1),nombre:j.nombre,descripcion:j.descripcion,tipo_interactivo:j.tipo_interactivo,icono:j.icono,activo:true}));
}

async function avanzarPaqueteAutomaticoSiCorresponde(row, hoyLima, diaHabilitadoHoy){
    const activo=row && row.minijuegos_activo && typeof row.minijuegos_activo==='object' ? row.minijuegos_activo : {};
    if (diaHabilitadoHoy!==true || activo.activo!==true || activo.automatico===false || activo.fecha===hoyLima) return row;
    const paquetes=construirPaquetesMiniJuegos();
    const actualId=Math.max(1,Math.min(90,Number(activo.paqueteId)||1));
    const siguienteId=actualId>=90?1:actualId+1;
    const paquete=paquetes[siguienteId-1];
    const baseResult=await pool.query('SELECT tareas_config FROM configuracion WHERE id=1');
    const base=Array.isArray(baseResult.rows[0]&&baseResult.rows[0].tareas_config)?baseResult.rows[0].tareas_config:[];
    const tareas=construirTareasDePaquete(paquete,base);
    const payload={activo:true,automatico:true,paqueteId:siguienteId,fecha:hoyLima,tareas,rotacionAnterior:actualId};
    const updated=await pool.query(`UPDATE configuracion SET minijuegos_activo=$1,tareas_config=$2,tareas_activacion=NOW(),tareas_activacion_dia=$3::date,tareas_pausadas=FALSE,tareas_autorizadas=TRUE,updated_at=NOW() WHERE id=1 AND minijuegos_activo->>'fecha'=$4 RETURNING minijuegos_activo,tareas_config,tareas_activacion`,[JSON.stringify(payload),JSON.stringify(tareas),hoyLima,String(activo.fecha||'')]);
    if (!updated.rows.length) {
        const reread=await pool.query('SELECT minijuegos_activo,tareas_config,tareas_activacion FROM configuracion WHERE id=1');
        return reread.rows[0]||row;
    }
    await pool.query(`UPDATE users SET tareas_completadas_hoy='[]'::jsonb,ultima_fecha_tareas=$1,cobro_tareas_fecha=NULL,cobro_tareas_monto=0`,[hoyLima]);
    return updated.rows[0];
}

app.get('/api/admin/minigames/library', authenticate, isAdmin, async (req,res)=>{
    try{const paquetes=construirPaquetesMiniJuegos();const r=await pool.query(`ALTER TABLE configuracion ADD COLUMN IF NOT EXISTS minijuegos_activo JSONB DEFAULT '{}'::jsonb`);const q=await pool.query('SELECT minijuegos_activo FROM configuracion WHERE id=1');const activo=q.rows[0]&&q.rows[0].minijuegos_activo||{};res.json({total:450,totalPaquetes:90,paquetes,activo});}
    catch(e){console.error('Error biblioteca mini juegos:',e);res.status(500).json({error:'No se pudo cargar la biblioteca'});}
});
app.get('/api/tasks/minigames', authenticate, async (req,res)=>{
    try{await pool.query(`ALTER TABLE configuracion ADD COLUMN IF NOT EXISTS minijuegos_activo JSONB DEFAULT '{}'::jsonb`);const q=await pool.query('SELECT minijuegos_activo FROM configuracion WHERE id=1');const activo=q.rows[0]&&q.rows[0].minijuegos_activo||{};res.json({activo:activo.activo===true,paqueteId:activo.paqueteId||null,fecha:activo.fecha||null,tareas:Array.isArray(activo.tareas)?activo.tareas:[]});}
    catch(e){console.error('Error leyendo mini juegos activos:',e);res.status(500).json({error:'No se pudieron cargar los mini juegos'});}
});
app.put('/api/admin/minigames/activate', authenticate, isAdmin, async (req,res)=>{
    try{
        const paqueteId=Math.max(1,Math.min(90,Number(req.body.paqueteId||0)));if(!Number.isInteger(paqueteId))return res.status(400).json({error:'Paquete inválido'});
        const paquetes=construirPaquetesMiniJuegos(),paquete=paquetes[paqueteId-1];
        await pool.query(`CREATE TABLE IF NOT EXISTS configuracion (id SERIAL PRIMARY KEY, tiempo_produccion INTEGER DEFAULT 10, puntos_por_codigo INTEGER DEFAULT 10, updated_at TIMESTAMP DEFAULT NOW())`);
        await pool.query(`ALTER TABLE configuracion ADD COLUMN IF NOT EXISTS minijuegos_activo JSONB DEFAULT '{}'::jsonb, ADD COLUMN IF NOT EXISTS tareas_activacion TIMESTAMP, ADD COLUMN IF NOT EXISTS tareas_pausadas BOOLEAN DEFAULT FALSE, ADD COLUMN IF NOT EXISTS tareas_autorizadas BOOLEAN DEFAULT FALSE`);
        const q=await pool.query('SELECT tareas_config FROM configuracion WHERE id=1');const base=Array.isArray(q.rows[0]&&q.rows[0].tareas_config)?q.rows[0].tareas_config:[];
        const tareas=construirTareasDePaquete(paquete,base);
        const fecha=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Lima'}).format(new Date());const payload={activo:true,automatico:true,paqueteId,fecha,tareas,rotacionAnterior:null};
        const r=await pool.query(`INSERT INTO configuracion(id,minijuegos_activo,tareas_config,tareas_activacion,tareas_pausadas,tareas_autorizadas,updated_at) VALUES(1,$1,$2,NOW(),FALSE,TRUE,NOW()) ON CONFLICT(id) DO UPDATE SET minijuegos_activo=$1,tareas_config=$2,tareas_activacion=NOW(),tareas_pausadas=FALSE,tareas_autorizadas=TRUE,updated_at=NOW() RETURNING minijuegos_activo,tareas_config,tareas_activacion`,[JSON.stringify(payload),JSON.stringify(tareas)]);
        res.json({message:'Paquete '+paqueteId+' activado para hoy',paqueteId,activo:r.rows[0].minijuegos_activo,tareas:r.rows[0].tareas_config});
    }catch(e){console.error('Error activando paquete:',e);res.status(500).json({error:'No se pudo activar el paquete'});}
});

app.get('/api/tasks/config', authenticate, async (req, res) => {
    try {
        await pool.query(`CREATE TABLE IF NOT EXISTS configuracion (id SERIAL PRIMARY KEY, tiempo_produccion INTEGER DEFAULT 10, puntos_por_codigo INTEGER DEFAULT 10, updated_at TIMESTAMP DEFAULT NOW())`);
        await pool.query(`ALTER TABLE configuracion ADD COLUMN IF NOT EXISTS hora_cobro VARCHAR(5) DEFAULT '20:00'`);
        await pool.query(`ALTER TABLE configuracion ADD COLUMN IF NOT EXISTS minijuegos_activo JSONB DEFAULT '{}'::jsonb`);
        await pool.query(`ALTER TABLE configuracion ADD COLUMN IF NOT EXISTS tareas_activacion_dia DATE, ADD COLUMN IF NOT EXISTS tareas_dias_activos JSONB DEFAULT '[1,2,3,4,5]'::jsonb, ADD COLUMN IF NOT EXISTS tareas_syd JSONB DEFAULT '[]'::jsonb`);
        const result = await pool.query('SELECT tareas_config, tareas_syd, tareas_activacion, tareas_activacion_dia, tareas_pausadas, tareas_autorizadas, tareas_dias_activos, hora_cobro, puntos_por_plan, minijuegos_activo FROM configuracion WHERE id = 1');
        const row = result.rows[0] || {};
        const hoyLima = normalizarFechaLima(new Date());
        const fechaActivacion = row.tareas_activacion_dia ? String(row.tareas_activacion_dia).slice(0, 10) : (row.tareas_activacion ? (String(row.tareas_activacion).match(/^\d{4}-\d{2}-\d{2}/) ? String(row.tareas_activacion).slice(0, 10) : normalizarFechaLima(new Date(row.tareas_activacion))) : null);
        const pausadas = row.tareas_pausadas === true;
        const autorizacionExplicita = row.tareas_autorizadas === true;
        const diasActivos = normalizarDiasActivos(row.tareas_dias_activos);
        const diaSemanaActual = obtenerDiaSemanaLima();
        const diaHabilitadoHoy = diasActivos.includes(diaSemanaActual);
        const rowConRotacion = await avanzarPaqueteAutomaticoSiCorresponde(row, hoyLima, diaHabilitadoHoy);
        if (rowConRotacion && rowConRotacion.minijuegos_activo) row.minijuegos_activo = rowConRotacion.minijuegos_activo;
        if (rowConRotacion && rowConRotacion.tareas_config) row.tareas_config = rowConRotacion.tareas_config;
        const paqueteActivo = row.minijuegos_activo && row.minijuegos_activo.activo === true && row.minijuegos_activo.fecha === hoyLima;
        const esSabadoODomingo = diaSemanaActual === 6 || diaSemanaActual === 0;
        const todasSyD = Array.isArray(row.tareas_syd) ? row.tareas_syd : [];
        const diaSyD = diaSemanaActual === 6 ? 'sabado' : 'domingo';
        const tareasSyD = todasSyD.filter(t => String(t.dia || 'ambos').toLowerCase() === diaSyD || String(t.dia || '').toLowerCase() === 'ambos');
        const tareasBase = (esSabadoODomingo ? tareasSyD : (Array.isArray(row.tareas_config) && row.tareas_config.length ? row.tareas_config : tareasPorDefecto)).slice(0, 3);
        const tareasConfiguradas = esSabadoODomingo
            ? tareasBase
            : paqueteActivo && Array.isArray(row.minijuegos_activo.tareas) && row.minijuegos_activo.tareas.length
            ? row.minijuegos_activo.tareas.slice(0, 3).map((j, i) => Object.assign({}, j, {
                hora: tareasBase[i] && tareasBase[i].hora !== undefined ? tareasBase[i].hora : j.hora,
                minuto: tareasBase[i] && tareasBase[i].minuto !== undefined ? tareasBase[i].minuto : j.minuto,
                duracionMinutos: tareasBase[i] && tareasBase[i].duracionMinutos !== undefined ? tareasBase[i].duracionMinutos : j.duracionMinutos,
                sin_horario: tareasBase[i] && tareasBase[i].sin_horario !== undefined ? tareasBase[i].sin_horario : j.sin_horario,
                activo: tareasBase[i] && tareasBase[i].activo !== undefined ? tareasBase[i].activo : j.activo
            }))
            : tareasBase;
        res.json({
            tareas: tareasConfiguradas,
            fecha: row.tareas_activacion || null,
            fechaDia: fechaActivacion,
            hoy: hoyLima,
            pausadas: pausadas,
            // La autorización diaria se determina por la fecha guardada y la pausa.
            // El booleano antiguo puede quedar FALSE después de una pausa y no debe bloquear
            // una reactivación válida del mismo día.
            autorizadasHoy: !pausadas && diaHabilitadoHoy,
            autorizadas: autorizacionExplicita,
            diasActivos,
            diaSemanaActual,
            diaHabilitadoHoy,
            horaCobro: row.hora_cobro || '20:00',
            hora_cobro: row.hora_cobro || '20:00',
            puntosPorPlan: row.puntos_por_plan || { Temporal: 5, Trader: 8, Analista: 13, Gestor: 17, Master: 27, Elite: 42 },
            tareasSyD: Array.isArray(row.tareas_syd) ? row.tareas_syd : []
        });
    } catch (error) {
        console.error('Error obteniendo configuración de tareas:', error);
        res.status(500).json({ error: 'Error al obtener configuración de tareas' });
    }
});

app.post('/api/admin/tasks/activate', authenticate, isAdmin, async (req, res) => {
    try {
        await pool.query(`ALTER TABLE configuracion ADD COLUMN IF NOT EXISTS tareas_activacion TIMESTAMP, ADD COLUMN IF NOT EXISTS tareas_pausadas BOOLEAN DEFAULT FALSE, ADD COLUMN IF NOT EXISTS tareas_autorizadas BOOLEAN DEFAULT FALSE, ADD COLUMN IF NOT EXISTS tareas_activacion_dia DATE`);
        const hoyLima = normalizarFechaLima(new Date());
        const previo = await pool.query('SELECT tareas_activacion, tareas_activacion_dia FROM configuracion WHERE id = 1');
        const valorPrevio = previo.rows[0]?.tareas_activacion;
        const fechaPrevia = previo.rows[0]?.tareas_activacion_dia ? String(previo.rows[0].tareas_activacion_dia).slice(0, 10) : (valorPrevio ? (String(valorPrevio).match(/^\d{4}-\d{2}-\d{2}/) ? String(valorPrevio).slice(0, 10) : normalizarFechaLima(new Date(valorPrevio))) : null);
        const r = await pool.query(`UPDATE configuracion SET tareas_activacion = NOW(), tareas_activacion_dia = $1::date, tareas_pausadas = FALSE, tareas_autorizadas = TRUE, updated_at = NOW() WHERE id = 1 RETURNING tareas_activacion, tareas_activacion_dia, tareas_pausadas, tareas_autorizadas`, [hoyLima]);
        if (fechaPrevia !== hoyLima) {
            await pool.query(`UPDATE users SET tareas_completadas_hoy = '[]'::jsonb, ultima_fecha_tareas = $1, cobro_tareas_fecha = NULL, cobro_tareas_monto = 0`, [hoyLima]);
        }
        if (!r.rows.length) return res.status(404).json({error:'No existe la configuración de tareas'});
        res.json({message:'Tareas activadas para hoy', autorizadasHoy:true, fechaDia:hoyLima, config:r.rows[0]});
    } catch (error) { console.error('Error activando tareas:', error); res.status(500).json({error:'No se pudieron activar las tareas'}); }
});

app.post('/api/admin/tasks/reset-today', authenticate, isAdmin, async (req, res) => {
    try {
        const hoyLima = normalizarFechaLima(new Date());
        const r = await pool.query(`UPDATE users SET tareas_completadas_hoy = '[]'::jsonb, ultima_fecha_tareas = $1, cobro_tareas_fecha = NULL, cobro_tareas_monto = 0 WHERE plan IS NOT NULL RETURNING id`, [hoyLima]);
        res.json({message:'Tareas reiniciadas para hoy', usuariosAfectados:r.rowCount});
    } catch (error) { console.error('Error reiniciando tareas:', error); res.status(500).json({error:'No se pudieron reiniciar las tareas'}); }
});

app.post('/api/admin/tasks/pause', authenticate, isAdmin, async (req, res) => {
    try {
        await pool.query(`ALTER TABLE configuracion ADD COLUMN IF NOT EXISTS tareas_activacion TIMESTAMP, ADD COLUMN IF NOT EXISTS tareas_pausadas BOOLEAN DEFAULT FALSE, ADD COLUMN IF NOT EXISTS tareas_autorizadas BOOLEAN DEFAULT FALSE, ADD COLUMN IF NOT EXISTS tareas_activacion_dia DATE`);
        const r = await pool.query(`UPDATE configuracion SET tareas_pausadas = TRUE, tareas_autorizadas = FALSE, updated_at = NOW() WHERE id = 1 RETURNING tareas_activacion, tareas_activacion_dia, tareas_pausadas, tareas_autorizadas`);
        if (!r.rows.length) return res.status(404).json({error:'No existe la configuración de tareas'});
        res.json({message:'Tareas pausadas', config:r.rows[0]});
    } catch (error) { console.error('Error pausando tareas:', error); res.status(500).json({error:'No se pudieron pausar las tareas'}); }
});

app.put('/api/admin/tasks/config', authenticate, isAdmin, async (req, res) => {
    try {
        const tareas = (Array.isArray(req.body.tareas) ? req.body.tareas : tareasPorDefecto).slice(0, 3);
        await pool.query(`ALTER TABLE configuracion ADD COLUMN IF NOT EXISTS tareas_activacion_dia DATE`);
        const actual = await pool.query('SELECT tareas_activacion, tareas_activacion_dia, tareas_pausadas, tareas_autorizadas, hora_cobro FROM configuracion WHERE id = 1');
        const previo = actual.rows[0] || {};
        const fecha = req.body.fecha !== undefined && req.body.fecha !== null ? req.body.fecha : (previo.tareas_activacion || null);
        const pausadas = req.body.pausadas !== undefined ? req.body.pausadas === true : previo.tareas_pausadas === true;
        // Compatibilidad con versiones antiguas del admin: si se envía una fecha
        // junto con pausadas:false, se trata de una activación explícita.
        const activacionPorConfiguracion = req.body.pausadas !== undefined && pausadas === false && fecha !== null;
        const autorizadas = req.body.autorizadas !== undefined ? req.body.autorizadas === true : (activacionPorConfiguracion ? true : previo.tareas_autorizadas === true);
        const fechaDia = normalizarFechaLima(fecha) || normalizarFechaLima(previo.tareas_activacion_dia);
        const horaSolicitada = String(req.body.horaCobro || req.body.hora_cobro || previo.hora_cobro || '20:00');
        const horaCobro = /^([01]\d|2[0-3]):[0-5]\d$/.test(horaSolicitada) ? horaSolicitada : '20:00';
        await pool.query(`ALTER TABLE configuracion ADD COLUMN IF NOT EXISTS hora_cobro VARCHAR(5) DEFAULT '20:00'`);
        await pool.query(`CREATE TABLE IF NOT EXISTS configuracion (id SERIAL PRIMARY KEY, tiempo_produccion INTEGER DEFAULT 10, puntos_por_codigo INTEGER DEFAULT 10, updated_at TIMESTAMP DEFAULT NOW())`);
        const result = await pool.query(
            `INSERT INTO configuracion (id, tareas_config, tareas_activacion, tareas_activacion_dia, tareas_pausadas, tareas_autorizadas, hora_cobro, updated_at)
             VALUES (1, $1, $2, $6::date, $3, $4, $5, NOW())
             ON CONFLICT (id) DO UPDATE SET tareas_config = $1, tareas_activacion = $2, tareas_activacion_dia = COALESCE($6::date, configuracion.tareas_activacion_dia), tareas_pausadas = $3, tareas_autorizadas = $4, hora_cobro = $5, updated_at = NOW()
             RETURNING tareas_config, tareas_activacion, tareas_activacion_dia, tareas_pausadas, tareas_autorizadas, hora_cobro`,
            [JSON.stringify(tareas), fecha, pausadas, autorizadas, horaCobro, fechaDia]
        );
        res.json({ message: 'Configuración de tareas actualizada', config: result.rows[0] });
    } catch (error) {
        console.error('Error guardando configuración de tareas:', error);
        res.status(500).json({ error: 'Error al guardar configuración de tareas' });
    }
});

app.get('/api/admin/tasks/syd', authenticate, isAdmin, async (req,res)=>{
    try {
        await pool.query(`ALTER TABLE configuracion ADD COLUMN IF NOT EXISTS tareas_syd JSONB DEFAULT '[]'::jsonb`);
        const q=await pool.query('SELECT tareas_syd FROM configuracion WHERE id=1');
        res.json({tareas:Array.isArray(q.rows[0]?.tareas_syd)?q.rows[0].tareas_syd:[]});
    } catch(e){ console.error(e); res.status(500).json({error:'No se pudieron cargar las tareas SyD'}); }
});
app.put('/api/admin/tasks/syd', authenticate, isAdmin, async (req,res)=>{
    try {
        await pool.query(`ALTER TABLE configuracion ADD COLUMN IF NOT EXISTS tareas_syd JSONB DEFAULT '[]'::jsonb`);
        const raw=Array.isArray(req.body.tareas)?req.body.tareas:[];
        const tareas=raw.slice(0,10).map((t,i)=>({
            id:String(t.id||t.catalogoId||('syd_'+(i+1))), catalogoId:t.catalogoId||t.id||null,
            nombre:String(t.nombre||('Tarea SyD '+(i+1))), descripcion:String(t.descripcion||''), icono:String(t.icono||'📋'),
            tipo_interactivo:String(t.tipo_interactivo||''), dia:['sabado','domingo','ambos'].includes(String(t.dia||'').toLowerCase())?String(t.dia).toLowerCase():'ambos',
            hora:Math.max(0,Math.min(23,Number(t.hora)||0)), minuto:Math.max(0,Math.min(59,Number(t.minuto)||0)),
            duracionMinutos:Math.max(1,Math.min(10080,Number(t.duracionMinutos)||30)), activo:t.activo!==false
        }));
        const q=await pool.query(`INSERT INTO configuracion(id,tareas_syd,updated_at) VALUES(1,$1::jsonb,NOW()) ON CONFLICT(id) DO UPDATE SET tareas_syd=$1::jsonb,updated_at=NOW() RETURNING tareas_syd`,[JSON.stringify(tareas)]);
        res.json({message:'Tareas SyD guardadas',tareas:q.rows[0].tareas_syd});
    } catch(e){ console.error(e); res.status(500).json({error:'No se pudieron guardar las tareas SyD'}); }
});
app.put('/api/admin/tasks/schedule', authenticate, isAdmin, async (req, res) => {
    try {
        await pool.query(`ALTER TABLE configuracion ADD COLUMN IF NOT EXISTS tareas_dias_activos JSONB DEFAULT '[1,2,3,4,5]'::jsonb`);
        const diasActivos = normalizarDiasActivos(req.body && (req.body.diasActivos ?? req.body.dias_activos));
        const r = await pool.query(`INSERT INTO configuracion (id, tareas_dias_activos, updated_at) VALUES (1, $1::jsonb, NOW()) ON CONFLICT (id) DO UPDATE SET tareas_dias_activos = $1::jsonb, updated_at = NOW() RETURNING tareas_dias_activos`, [JSON.stringify(diasActivos)]);
        res.json({ message: 'Días activos guardados', diasActivos: normalizarDiasActivos(r.rows[0].tareas_dias_activos) });
    } catch (error) {
        console.error('Error guardando días activos:', error.message);
        res.status(500).json({ error: 'No se pudieron guardar los días activos' });
    }
});
app.post('/api/user/redeem', authenticate, async (req,res)=>{
    const client=await pool.connect();
    try{
        await client.query('BEGIN');
        const cq=await client.query('SELECT catalogos_config FROM configuracion WHERE id=1');
        const cfg=(cq.rows[0]&&cq.rows[0].catalogos_config)||{};
        const id=String(req.body&& (req.body.canjeId||req.body.id||req.body.codigo)||'');
        const canjes=Array.isArray(cfg.canjes)?cfg.canjes:[];
        const canje=canjes.find(x=>String(x&& (x.id||x.codigo)||'')===id);
        if(!canje) throw new Error('Canje no encontrado');
        const costo=Number(canje.costoPuntos||0), monto=Number(canje.montoUSDT||canje.monto||canje.amount||0);
        if(!Number.isFinite(costo)||costo<=0||!Number.isFinite(monto)||monto<=0) throw new Error('Canje inválido');
        const uq=await client.query('SELECT * FROM users WHERE id=$1 FOR UPDATE',[req.userId]);
        if(!uq.rows.length) throw new Error('Usuario no encontrado');
        const u=uq.rows[0], puntos=Number(u.puntos||0);
        if(puntos<costo) return (await client.query('ROLLBACK'),res.status(409).json({error:'Puntos insuficientes',puntos:puntos,costo:costo}));
        const fecha=new Date().toISOString();
        const cr=Array.isArray(u.canjes_realizados)?u.canjes_realizados:[];
        const liquidacion=liquidarRecompensaUSDT(monto);
        const solicitud={nombre:canje.nombre||canje.titulo||'Canje',puntos:costo,monto:liquidacion.montoNeto,montoBruto:liquidacion.montoBruto,comision:liquidacion.comision,porcentajeComision:APEX_REWARD_COMMISSION_PERCENT,fecha:fecha,estado:'pendiente'};
        const saved=await client.query(`UPDATE users SET puntos=COALESCE(puntos,0)-$1,canjes_realizados=$2::jsonb WHERE id=$3 RETURNING *`,[costo,JSON.stringify(cr.concat(solicitud)),req.userId]);
        await client.query('COMMIT');
        res.json({message:'Solicitud de canje enviada',premio:monto,montoNeto:liquidacion.montoNeto,comision:liquidacion.comision,porcentajeComision:APEX_REWARD_COMMISSION_PERCENT,puntosDescontados:costo,pendienteAprobacion:true,user:publicUserData(saved.rows[0])});
    }catch(e){try{await client.query('ROLLBACK')}catch(_){}res.status(400).json({error:e.message||'No se pudo procesar el canje'});}finally{client.release();}
});
function normalizarTipoRecompensa(value) {
    const v = String(value || '').trim().toLowerCase();
    if (v.includes('cofre')) return 'cofres_usos';
    if (v.includes('ruleta')) return 'ruleta_usos';
    if (v.includes('dado')) return 'dados_usos';
    if (v.includes('usdt') || v.includes('usd') || v.includes('saldo') || v.includes('dinero')) return 'usdt';
    return 'puntos';
}
function normalizarTipoCupon(value) {
    const v = String(value || '').trim().toLowerCase().replace(/\s+/g, '_');
    if (v.includes('descuento') && v.includes('retiro')) return 'descuento_retiro';
    if (v.includes('descuento') && v.includes('refer')) return 'descuento_referido';
    if (v.includes('bono') && v.includes('deposit')) return 'bono_deposito';
    if (v.includes('punto')) return 'puntos';
    if (v.includes('usdt') || v.includes('usd') || v.includes('saldo') || v.includes('dinero')) return 'usdt';
    if (v.includes('cofre')) return 'cofres_usos';
    if (v.includes('ruleta')) return 'ruleta_usos';
    if (v.includes('dado')) return 'dados_usos';
    return 'puntos';
}
function normalizarCatalogo(catalogo, tipo, index) {
    const x = catalogo && typeof catalogo === 'object' ? {...catalogo} : {};
    x.id = String(x.id || x.codigo || `${tipo}_${index + 1}`);
    x.nombre = String(x.nombre || x.titulo || `${tipo} ${index + 1}`).trim();
    x.descripcion = String(x.descripcion || '').trim();
    if (tipo === 'logro') {
        x.meta = Math.max(1, Math.floor(Number(x.meta ?? x.objetivo ?? x.meta_cantidad ?? 1)) || 1);
        x.tipo_recompensa = normalizarTipoRecompensa(x.tipo_recompensa || x.tipoRecompensa || x.recompensa_tipo);
        x.recompensa = Math.max(0, Number(x.recompensa ?? x.cantidad ?? x.premio ?? 0) || 0);
        x.dias_vigencia = Math.max(0, Math.floor(Number(x.dias_vigencia ?? x.diasVigencia ?? x.dias ?? 0)) || 0);
    }
    if (tipo === 'cupon') {
        x.codigo = String(x.codigo || x.id).trim().toUpperCase();
        x.tipo = normalizarTipoCupon(x.tipo_recompensa || x.tipo || x.beneficio);
        x.valor = Math.max(0, Number(x.valor ?? x.monto ?? x.amount ?? 0) || 0);
        x.dias_vigencia = Math.max(1, Math.floor(Number(x.dias_vigencia ?? x.dias ?? 7)) || 7);
        x.max_usos = Math.max(1, Math.floor(Number(x.max_usos ?? x.limite_usos ?? 1)) || 1);
        x.activo = x.activo !== false;
    }
    return x;
}
function normalizarCatalogos(body) {
    return {
        canjes: (Array.isArray(body.canjes) ? body.canjes : []).map((x,i) => normalizarCatalogo(x,'canje',i)),
        logros: (Array.isArray(body.logros) ? body.logros : []).map((x,i) => normalizarCatalogo(x,'logro',i)),
        cupones: (Array.isArray(body.cupones) ? body.cupones : []).map((x,i) => normalizarCatalogo(x,'cupon',i))
    };
}

app.post('/api/user/coupons/use', authenticate, async (req, res) => {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const q = await client.query('SELECT * FROM users WHERE id=$1 FOR UPDATE', [req.userId]);
        if (!q.rows.length) throw new Error('Usuario no encontrado');
        const u=q.rows[0], code=String(req.body.codigo || req.body.cuponId || '').trim().toUpperCase();
        if (!code) throw new Error('Código de cupón requerido');
        const cRow=await client.query('SELECT catalogos_config FROM configuracion WHERE id=1');
        const catalogs=normalizarCatalogos(cRow.rows[0]?.catalogos_config || {});
        const coupon=catalogs.cupones.find(x=>x.codigo===code || x.id===code);
        if (!coupon || coupon.activo===false) throw new Error('Cupón inválido o inactivo');
        const assigned=Array.isArray(u.cupones_asignados)?u.cupones_asignados:[];
        const ai=assigned.findIndex(x=>String(x?.codigo||x?.cuponId||x?.id||'').toUpperCase()===code && !x.usado);
        if (ai<0) throw new Error('No tienes este cupón disponible');
        const item=assigned[ai]; item.usado=true; item.usado_en=new Date().toISOString();
        const value=Number(coupon.valor||0), type=normalizarTipoCupon(coupon.tipo);
        const liquidacion=type==='usdt'?liquidarRecompensaUSDT(value):{montoBruto:value,comision:0,montoNeto:value};
        const benefit={tipo:type,valor:value,valorNeto:liquidacion.montoNeto,comision:liquidacion.comision,porcentajeComision:type==='usdt'?APEX_REWARD_COMMISSION_PERCENT:0,codigo:coupon.codigo,activadoEn:new Date().toISOString()};
        item.beneficio_aplicado={tipo:type,valor:value,valorNeto:liquidacion.montoNeto,comision:liquidacion.comision};
        let balance=0,points=0,usage={};
        if(type==='usdt') balance=liquidacion.montoNeto; else if(type==='puntos') points=Math.floor(value); else if(['ruleta_usos','cofres_usos','dados_usos'].includes(type)) usage[type]=Math.floor(value);
        const hist=Array.isArray(u.historial_detallado)?u.historial_detallado:[];
        hist.push({tipo:'cupon',concepto:type==='usdt'?`Cupón utilizado: ${coupon.nombre} · ${value.toFixed(2)} - 23% = ${balance.toFixed(2)} USDT`:`Cupón utilizado: ${coupon.nombre}`,monto:balance,montoBruto:liquidacion.montoBruto,comision:liquidacion.comision,porcentajeComision:benefit.porcentajeComision,puntos:points,beneficio:benefit,fecha:new Date().toISOString(),estado:'acreditado'});
        await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS bonusReferidoActivo JSONB DEFAULT NULL, ADD COLUMN IF NOT EXISTS bonusDepositoActivo JSONB DEFAULT NULL`);
        const retiroActivo=type==='descuento_retiro'?JSON.stringify(benefit):JSON.stringify(u.descuentoRetiroActivo||null), referidoActivo=type==='descuento_referido'?JSON.stringify(benefit):JSON.stringify(u.bonusReferidoActivo||null), depositoActivo=type==='bono_deposito'?JSON.stringify(benefit):JSON.stringify(u.bonusDepositoActivo||null);
        const out=await client.query(`UPDATE users SET balance=COALESCE(balance,0)+$1,puntos=COALESCE(puntos,0)+$2,cupones_asignados=$3::jsonb,ruleta_usos=COALESCE(ruleta_usos,0)+$4,cofres_usos=COALESCE(cofres_usos,0)+$5,dados_usos=COALESCE(dados_usos,0)+$6,total_ganado=COALESCE(total_ganado,0)+$1,ganado_semanal=CASE WHEN COALESCE(ganado_semanal_inicio,$8::date)=$8::date THEN COALESCE(ganado_semanal,0)+$1 ELSE $1 END,ganado_semanal_inicio=$8::date,descuentoRetiroActivo=$10::jsonb,bonusReferidoActivo=$11::jsonb,bonusDepositoActivo=$12::jsonb,historial_detallado=$7::jsonb WHERE id=$9 RETURNING *`,[balance,points,JSON.stringify(assigned),usage.ruleta_usos||0,usage.cofres_usos||0,usage.dados_usos||0,JSON.stringify(hist),inicioSemanaLima(new Date()),req.userId,retiroActivo,referidoActivo,depositoActivo]);
        await client.query('COMMIT');
        res.json({message:'Cupón utilizado correctamente',beneficio:{tipo:type,valor:value,valorNeto:balance,comision:liquidacion.comision,porcentajeComision:benefit.porcentajeComision},user:publicUserData(out.rows[0])});
    } catch(e) { try{await client.query('ROLLBACK')}catch(_){} res.status(400).json({error:e.message}); } finally { client.release(); }
});

app.get('/api/catalogs/config', authenticate, async (req,res)=>{try{await pool.query(`ALTER TABLE configuracion ADD COLUMN IF NOT EXISTS catalogos_config JSONB DEFAULT '{}'::jsonb`);const r=await pool.query('SELECT catalogos_config FROM configuracion WHERE id=1');const c=(r.rows[0]&&r.rows[0].catalogos_config)||{};res.json({canjes:Array.isArray(c.canjes)?c.canjes:[],logros:Array.isArray(c.logros)?c.logros:[],cupones:Array.isArray(c.cupones)?c.cupones:[]})}catch(e){res.status(500).json({error:'Error obteniendo catálogos'})}});
app.put('/api/admin/catalogs/config', authenticate, isAdmin, async (req,res)=>{try{await pool.query(`ALTER TABLE configuracion ADD COLUMN IF NOT EXISTS catalogos_config JSONB DEFAULT '{}'::jsonb`);const c=normalizarCatalogos(req.body || {});const r=await pool.query(`INSERT INTO configuracion(id,catalogos_config,updated_at) VALUES(1,$1,NOW()) ON CONFLICT(id) DO UPDATE SET catalogos_config=$1,updated_at=NOW() RETURNING catalogos_config`,[JSON.stringify(c)]);res.json({message:'Catálogos guardados',config:r.rows[0].catalogos_config})}catch(e){console.error(e);res.status(500).json({error:'Error guardando catálogos'})}});

app.post('/api/user/game/prize', authenticate, async (req,res)=>{
  const game=String(req.body.game||'').toLowerCase(); const requestedAmount=Number(req.body.amount||0);
  const usage={ruleta:'ruleta_usos',cofre:'cofres_usos',dados:'dados_usos'}[game];
  const prizeField={ruleta:'premio_ruleta',cofre:'premio_cofre',dados:'premio_dados'}[game];
  if(!usage||!prizeField||!Number.isFinite(requestedAmount)||requestedAmount<0) return res.status(400).json({error:'Premio inválido'});
  const client=await pool.connect();
  try{await client.query('BEGIN'); const q=await client.query(`SELECT * FROM users WHERE id=$1 FOR UPDATE`,[req.userId]); if(!q.rows.length) throw new Error('Usuario no encontrado'); const u=q.rows[0]; const amount=Number(u[prizeField]||0); const usos=Number(u[usage]||0); if(amount<=0) {await client.query('ROLLBACK');return res.status(409).json({error:'Solo contacta al administrador para hacer uso de tu oportunidad'});} if(usos<=0) {await client.query('ROLLBACK');return res.status(409).json({error:'No tienes usos disponibles'});} const nombresJuego={ruleta:'Máquina de bolas',cofre:'Cofre del tesoro',dados:'Dados'}; const nombreJuego=nombresJuego[game]||game; const liquidacion=liquidarRecompensaUSDT(amount); const neto=liquidacion.montoNeto; const item={tipo:'juego',juego:game,actividad:nombreJuego,concepto:`Premio de ${nombreJuego}: ${amount.toFixed(2)} - 23% = ${neto.toFixed(2)} USDT`,monto:neto,montoBruto:amount,comision:liquidacion.comision,porcentajeComision:APEX_REWARD_COMMISSION_PERCENT,fecha:new Date().toISOString(),estado:'acreditado'}; const hist=Array.isArray(u.historial_detallado)?u.historial_detallado:[]; const hoy=normalizarFechaLima(new Date()); const inicioSemana=normalizarFechaLima(new Date(Date.now()-((obtenerDiaSemanaLima(new Date())+6)%7)*86400000)); const semanalInicio=normalizarFechaLima(u.ganado_semanal_inicio)||inicioSemana; const semanal=semanalInicio<inicioSemana?neto:Number(u.ganado_semanal||0)+neto; const out=await client.query(`UPDATE users SET balance=COALESCE(balance,0)+$1, ${usage}=GREATEST(COALESCE(${usage},0)-1,0), total_ganado=COALESCE(total_ganado,0)+$1, ganado_semanal=$2, ganado_semanal_inicio=$3, historial_detallado=$4::jsonb WHERE id=$5 RETURNING *`,[neto,semanal,inicioSemana,JSON.stringify(hist.concat(item)),req.userId]); await reconciliarAcumulados(req.userId, client); await client.query('COMMIT'); try { await crearNotificacion({ userId: req.userId, tipo: 'actividad', titulo: 'Premio acreditado', descripcion: `Premio bruto ${amount.toFixed(2)} USDT; comisión 23%; acreditado ${neto.toFixed(2)} USDT en ${game}`, accion: 'informativa', entidadId: `${game}:${new Date().toISOString().slice(0,10)}:${Date.now()}`, metadata: { game, amountBruto: amount, comision: liquidacion.comision, amount: neto } }); } catch (notificationError) { console.error('No se pudo crear notificación de premio:', notificationError.message); } res.json({message:'Premio acreditado',premio:amount,montoBruto:amount,montoNeto:neto,comision:liquidacion.comision,porcentajeComision:APEX_REWARD_COMMISSION_PERCENT,user:publicUserData(out.rows[0])});}catch(e){try{await client.query('ROLLBACK')}catch(_){} console.error('game prize',e);res.status(500).json({error:'No se pudo acreditar el premio'})}finally{client.release()}
});

// ============================================================
// HORA DE COBRO: LECTURA Y GUARDADO INDEPENDIENTES
// ============================================================
app.get('/api/tasks/claim-time', authenticate, async (req, res) => {
    try {
        await pool.query(`CREATE TABLE IF NOT EXISTS configuracion (id SERIAL PRIMARY KEY, tiempo_produccion INTEGER DEFAULT 10, puntos_por_codigo INTEGER DEFAULT 10, updated_at TIMESTAMP DEFAULT NOW())`);
        await pool.query(`ALTER TABLE configuracion ADD COLUMN IF NOT EXISTS hora_cobro VARCHAR(5) DEFAULT '20:00'`);
        const r = await pool.query('SELECT hora_cobro FROM configuracion WHERE id = 1');
        res.json({ horaCobro: (r.rows[0] && r.rows[0].hora_cobro) || '20:00', hora_cobro: (r.rows[0] && r.rows[0].hora_cobro) || '20:00' });
    } catch (e) { console.error('Error leyendo hora de cobro:', e); res.status(500).json({ error: 'No se pudo leer la hora de cobro' }); }
});
app.put('/api/admin/tasks/claim-time', authenticate, isAdmin, async (req, res) => {
    try {
        const hora = String(req.body.horaCobro || req.body.hora_cobro || '').trim();
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(hora)) return res.status(400).json({ error: 'La hora debe tener formato HH:MM' });
        await pool.query(`CREATE TABLE IF NOT EXISTS configuracion (id SERIAL PRIMARY KEY, tiempo_produccion INTEGER DEFAULT 10, puntos_por_codigo INTEGER DEFAULT 10, updated_at TIMESTAMP DEFAULT NOW())`);
        await pool.query(`ALTER TABLE configuracion ADD COLUMN IF NOT EXISTS hora_cobro VARCHAR(5) DEFAULT '20:00'`);
        const r = await pool.query(`INSERT INTO configuracion (id, hora_cobro, updated_at) VALUES (1, $1, NOW()) ON CONFLICT (id) DO UPDATE SET hora_cobro = $1, updated_at = NOW() RETURNING hora_cobro`, [hora]);
        res.json({ message: 'Hora de cobro guardada en NeonTech', horaCobro: r.rows[0].hora_cobro, hora_cobro: r.rows[0].hora_cobro });
    } catch (e) { console.error('Error guardando hora de cobro:', e); res.status(500).json({ error: 'No se pudo guardar la hora de cobro' }); }
});
// ============================================================
// COBRO DIARIO DE TAREAS: UNA SOLA VEZ POR DÍA
// ============================================================
app.post('/api/user/tasks/claim', authenticate, async (req, res) => {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await client.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [req.userId]);
        if (!result.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Usuario no encontrado' });
        }
        const u = result.rows[0];
        // La pausa administrativa solo bloquea el cobro de producción diaria.
        // No debe impedir login, perfil, retiros, juegos ni actividades asignadas.
        if (u.produccion_pausada === true) {
            await client.query('ROLLBACK');
            return res.status(403).json({ error: 'Privilegios insuficientes, comunícate con tu gerente' });
        }
        const cfgResult = await client.query('SELECT tareas_pausadas, tareas_activacion, tareas_activacion_dia, tareas_autorizadas, tareas_dias_activos, hora_cobro, puntos_por_plan FROM configuracion WHERE id = 1');
        const hoyLima = normalizarFechaLima(new Date());
        const fechaValor = cfgResult.rows[0]?.tareas_activacion;
        const fechaActivacion = fechaValor ? (String(fechaValor).match(/^\d{4}-\d{2}-\d{2}$/) ? String(fechaValor).slice(0, 10) : normalizarFechaLima(new Date(fechaValor))) : null;
        const horaCobro = String(cfgResult.rows[0]?.hora_cobro || '20:00');
        const [hCobro, mCobro] = horaCobro.split(':').map(Number);
        const partesHora = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Lima', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date()).split(':').map(Number);
        const minutoActual = partesHora[0] * 60 + partesHora[1];
        const minutoInicioCobro = hCobro * 60 + mCobro;
        if (minutoActual < minutoInicioCobro) {
            await client.query('ROLLBACK');
            return res.status(423).json({ error: 'Aún no es la hora de realizar el cobro. Estará disponible desde las ' + horaCobro + ' horas.' });
        }
        const diaActivoHoy = cfgResult.rows[0]?.tareas_pausadas !== true && normalizarDiasActivos(cfgResult.rows[0]?.tareas_dias_activos).includes(obtenerDiaSemanaLima());
        if (!diaActivoHoy) {
            await client.query('ROLLBACK');
            return res.status(423).json({ error: cfgResult.rows[0]?.tareas_pausadas === true ? 'Las tareas están pausadas por el administrador' : 'Las tareas no están habilitadas hoy según el calendario' });
        }
        const hoy = normalizarFechaLima(new Date());
        if (u.cobro_tareas_fecha && String(u.cobro_tareas_fecha).slice(0, 10) === hoy) {
            await client.query('ROLLBACK');
            return res.status(409).json({ error: 'El cobro de hoy ya fue realizado' });
        }
        const completadas = Array.isArray(u.tareas_completadas_hoy) ? u.tareas_completadas_hoy.filter(n => Number(n) >= 0 && Number(n) < 3) : [];
        const total = 3;
        if (completadas.length < 1) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Debes completar al menos una tarea antes de cobrar' });
        }
        // Cada una de las dos tareas necesarias representa 50%. La tercera es comodín.
        const porcentaje = Math.min(2, completadas.length) / 2;
        const planNormalizado = normalizarPlan(u.plan);
        // El catálogo oficial es la fuente de verdad. No usar daily_earnings
        // almacenado porque puede contener valores antiguos o incorrectos.
        const planConfig = planNormalizado ? PLANES_APEX[planNormalizado] : null;
        // Algunas cuentas antiguas conservan nombres como "Inicio" que ya no
        // aparecen en el catálogo fijo. En esos casos la cuenta sigue teniendo
        // la ganancia diaria y el monto del plan guardados en sus propias columnas.
        const diarioCatalogo = Number(planConfig?.daily || 0);
        const diarioGuardado = Number(u.daily_earnings ?? u.ingreso_diario ?? u.ganancia_diaria ?? 0);
        const diario = diarioCatalogo > 0 ? diarioCatalogo : diarioGuardado;
        const planText = String(u.plan || '').trim().toLowerCase();
        const noPlan = new Set(['', 'sin plan', 'sin_plan', 'sin-plan', 'sinplan', 'no plan', 'no_plan', 'ninguno', 'ninguna', 'null', 'undefined', 'none', 'n/a', 'na', 'false', '0']);
        const tieneNombrePlan = !noPlan.has(planText);
        const tieneDatosPlan = diario > 0 || Number(u.plan_amount || 0) > 0;
        const tienePlanActivo = tieneNombrePlan && tieneDatosPlan;
        if (!tienePlanActivo || diario <= 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Necesitas adquirir un plan activo antes de cobrar tareas' });
        }
        const recompensaBruta = Number((diario * porcentaje).toFixed(2));
        const liquidacion = liquidarRecompensaUSDT(recompensaBruta);
        const recompensa = liquidacion.montoNeto;
        const puntosConfig = (cfgResult.rows[0]?.puntos_por_plan && typeof cfgResult.rows[0].puntos_por_plan === 'object') ? cfgResult.rows[0].puntos_por_plan : { Temporal: 5, Trader: 8, Analista: 13, Gestor: 17, Master: 27, Elite: 42 };
        const puntosDefecto = { Temporal: 5, Trader: 8, Analista: 13, Gestor: 17, Master: 27, Elite: 42 };
        const puntosPlan = Number(puntosConfig[planNormalizado] ?? puntosDefecto[planNormalizado] ?? 0);
        const puntosAcreditar = completadas.length >= 2 ? Math.max(0, Math.round(puntosPlan)) : 0;
        const historial = Array.isArray(u.historial_detallado) ? u.historial_detallado : [];
        historial.push({ tipo: 'tareas_cobro', concepto: `Cobro de tareas: ${recompensaBruta.toFixed(2)} - 23% = ${recompensa.toFixed(2)} USDT`, actividad: 'Tareas diarias', monto: recompensa, montoBruto: recompensaBruta, comision: liquidacion.comision, porcentajeComision: APEX_REWARD_COMMISSION_PERCENT, puntos: puntosAcreditar, fecha: new Date().toISOString(), estado: 'aprobado' });
        const updated = await client.query(
            `UPDATE users SET balance = COALESCE(balance, 0) + $1, puntos = COALESCE(puntos,0) + $6, daily_earnings = $2, total_ganado=COALESCE(total_ganado,0)+$1, ganado_semanal=CASE WHEN COALESCE(ganado_semanal_inicio, CURRENT_DATE) < $3::date - ((EXTRACT(ISODOW FROM $3::date)::int)-1) THEN $1 ELSE COALESCE(ganado_semanal,0)+$1 END, ganado_semanal_inicio=$3::date - ((EXTRACT(ISODOW FROM $3::date)::int)-1), cobro_tareas_fecha = $3, cobro_tareas_monto = $1, historial_detallado = $4 WHERE id = $5 AND (cobro_tareas_fecha IS NULL OR cobro_tareas_fecha <> $3) RETURNING *`,
            [recompensa, diario, hoy, JSON.stringify(historial), req.userId, puntosAcreditar]
        );
        if (!updated.rows.length) {
            await client.query('ROLLBACK');
            return res.status(409).json({ error: 'El cobro de hoy ya fue realizado' });
        }
        await reconciliarAcumulados(req.userId, client);
        const saved = await client.query('SELECT * FROM users WHERE id=$1',[req.userId]);
        await client.query('COMMIT');
        res.json({ message: 'Cobro realizado', recompensa: recompensaBruta, montoBruto: recompensaBruta, montoNeto: recompensa, comision: liquidacion.comision, porcentajeComision: APEX_REWARD_COMMISSION_PERCENT, puntos: puntosAcreditar, porcentaje: Math.round(porcentaje * 100), user: publicUserData(saved.rows[0]) });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error en cobro diario:', error);
        res.status(500).json({ error: error.message || 'Error al procesar el cobro diario' });
    } finally {
        client.release();
    }
});

// ============================================================
// RUTAS DE ADMINISTRACIÓN
// ============================================================


// ============================================================
// RUTAS PÚBLICAS - VALIDAR CÓDIGOS
// ============================================================
app.post('/api/validate-code', authenticate, async (req, res) => {
    try {
        const { codigo } = req.body;
        
        const result = await pool.query(
            'SELECT * FROM codigos WHERE codigo = $1',
            [codigo]
        );
        
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Código inválido' });
        }
        
        const codigoData = result.rows[0];
        
        if (codigoData.fecha_expiracion && new Date() > new Date(codigoData.fecha_expiracion)) {
            return res.status(400).json({ error: 'Código expirado' });
        }
        
        // ✅ NO marcar como usado. Solo devolver que es válido.
        res.json({ 
            valid: true, 
            puntos: codigoData.puntos || 10,
            message: 'Código válido' 
        });
        
    } catch (error) {
        console.error('Error al validar código:', error);
        res.status(500).json({ error: 'Error en el servidor' });
    }
});

// Obtener todos los usuarios (solo admin)
app.get('/api/admin/users', authenticate, isAdmin, async (req, res) => {
    try {
        const token = req.headers.authorization?.split(' ')[1];
        if (!token) {
            return res.status(401).json({ error: 'Token no proporcionado' });
        }
        
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        // No registrar el contenido del JWT en producción.
        
        const adminCheck = await pool.query(
            'SELECT id, telefono, nombre, es_admin, es_super_admin FROM users WHERE id = $1',
            [decoded.userId]
        );
        
        console.log('👤 Verificación administrativa:', adminCheck.rows[0]?.es_admin ? 'autorizado' : 'denegado');
        
        
        if (!adminCheck.rows[0]?.es_admin) {
            console.log('❌ Acceso administrativo denegado.');
            return res.status(403).json({ error: 'Acceso denegado' });
        }
        await ensureApexLoansSchema();
        await ensureApexPlansV2();
        await ensureApexUserReferralGoalsSchema();
        const result = await pool.query(`
            SELECT u.*,
                   COALESCE(debt.debe, 0) AS deuda_pendiente,
                   COALESCE(debt.total_prestado, 0) AS total_prestado,
                   COALESCE(referral_goal.target, 2) AS referral_target,
                   referral_goal.manual_plan_acquired_at AS referral_manual_plan_acquired_at,
                   referral_goal.manual_status AS referral_manual_status
            FROM users u
            LEFT JOIN (
                SELECT user_id, SUM(outstanding) AS debe, SUM(amount) AS total_prestado
                FROM apex_loans
                GROUP BY user_id
            ) debt ON debt.user_id = u.id
            LEFT JOIN apex_user_referral_goals referral_goal ON referral_goal.user_id = u.id
            ORDER BY u.id ASC
        `);
        const users = result.rows || [];
        const resolveReferrer = apexReferralBuildUserLookup(users);
        const invitedCounts = new Map();
        users.forEach(invitee => {
            if (invitee.referral_manual_status === 'abandoned' || !apexReferralHasAcquiredPlan(invitee)) return;
            const referrer = resolveReferrer(invitee.referido_por);
            if (!referrer) return;
            const referrerKey = apexReferralPhoneKey(referrer.telefono);
            if (!referrerKey) return;
            invitedCounts.set(referrerKey, (invitedCounts.get(referrerKey) || 0) + 1);
        });
        users.forEach(user => {
            const today=normalizarFechaLima(new Date()), end=normalizarFechaLima(user.platform_access_until);
            user.platform_access_days_remaining = end && today ? Math.max(0, Math.floor((new Date(end+'T00:00:00Z')-new Date(today+'T00:00:00Z'))/86400000)+1) : 0;
            user.referral_invited_count = invitedCounts.get(apexReferralPhoneKey(user.telefono)) || 0;
            delete user.referral_manual_plan_acquired_at;
            delete user.referral_manual_status;
        });
        res.set('Cache-Control', 'no-store');
        res.json(users);
        
    } catch (error) {
        console.error('Error al obtener usuarios:', error);
        res.status(500).json({ error: 'Error en el servidor' });
    }
});

function apexReferralParseJson(value, fallback) {
    if (value && typeof value === 'object') return value;
    if (typeof value === 'string') {
        try { return JSON.parse(value); } catch (_) { return fallback; }
    }
    return fallback;
}
function apexReferralValidDate(value) {
    if (!value) return null;
    const time = new Date(value).getTime();
    return Number.isFinite(time) ? time : null;
}
function apexReferralFirstPlanDate(historyValue, inviteDatesValue) {
    const history = apexReferralParseJson(historyValue, []);
    const inviteDates = apexReferralParseJson(inviteDatesValue, {});
    const dates = [];
    const legacyDate = apexReferralValidDate(inviteDates?.fechaPrimerPlan);
    if (legacyDate !== null) dates.push(legacyDate);
    if (Array.isArray(history)) history.forEach(item => {
        if (String(item?.tipo || item?.type || '').toLowerCase() !== 'compra_plan') return;
        const time = apexReferralValidDate(item?.fecha || item?.date);
        if (time !== null) dates.push(time);
    });
    return dates.length ? new Date(Math.min(...dates)).toISOString() : null;
}
function apexReferralPhoneKey(value) {
    const raw = String(value || '').trim();
    return raw.replace(/\D/g, '') || raw.toLowerCase();
}
function apexReferralBuildUserLookup(rows) {
    const byPhoneExact = new Map();
    const byPhoneKey = new Map();
    const byCode = new Map();
    const byId = new Map();
    (rows || []).forEach(row => {
        const phone = String(row.telefono || '').trim();
        if (phone) {
            byPhoneExact.set(phone, row);
            byPhoneKey.set(apexReferralPhoneKey(phone), row);
        }
        const code = String(row.codigo_referido || '').trim().toUpperCase();
        if (code) byCode.set(code, row);
        const id = String(row.id || '').trim();
        if (id) byId.set(id, row);
    });
    return value => {
        const raw = String(value || '').trim();
        if (!raw) return null;
        return byPhoneExact.get(raw) || byCode.get(raw.toUpperCase()) || byPhoneKey.get(apexReferralPhoneKey(raw)) || byId.get(raw) || null;
    };
}
function apexReferralHasAcquiredPlan(row) {
    if (!row) return false;
    const manualPlanDate = apexReferralValidDate(row.manual_plan_acquired_at ?? row.referral_manual_plan_acquired_at);
    if (manualPlanDate !== null) return true;
    const automaticPlanDate = apexReferralValidDate(apexReferralFirstPlanDate(row.historial_detallado, row.fechas_invito));
    if (automaticPlanDate !== null) return true;
    const plan = String(row.plan || '').trim().toLowerCase();
    const noPlanMarkers = new Set(['', 'sin plan', 'sin_plan', 'sin-plan', 'sinplan', 'no plan', 'no_plan', 'no tiene plan', 'ninguno', 'ninguna', 'null', 'undefined', 'none', 'n/a', 'na', 'false', '0']);
    return !noPlanMarkers.has(plan) || Number(row.plan_amount || 0) > 0;
}
app.get('/api/admin/users/progress', authenticate, isAdmin, async (req, res) => {
    try {
        await ensureApexUserReferralGoalsSchema();
        const result = await pool.query(`
            SELECT u.id, u.telefono, u.codigo_referido, u.nombre, u.apellido, u.referido_por,
                   u.plan, u.plan_amount, u.fecha_registro, u.fechas_invito, u.historial_detallado,
                   COALESCE(g.target, 2) AS target,
                   g.manual_plan_acquired_at, COALESCE(g.deadline_adjust_days, 0) AS deadline_adjust_days,
                   g.deadline_adjusted_at, g.manual_status, g.manual_status_note,
                   g.manual_status_invitee_id, g.extra_days_until
            FROM users u
            LEFT JOIN apex_user_referral_goals g ON g.user_id = u.id
            WHERE LOWER(TRIM(COALESCE(u.telefono, ''))) <> 'admin'
            ORDER BY u.id ASC
        `);
        const rows = result.rows || [];
        const normalizePhone = value => String(value || '').trim();
        const phoneKey = apexReferralPhoneKey;
        const resolveReferrer = apexReferralBuildUserLookup(rows);
        const directChildren = new Map();
        rows.forEach(row => {
            const parent = resolveReferrer(row.referido_por);
            if (!parent) return;
            const parentKey = phoneKey(parent.telefono);
            if (!parentKey) return;
            if (!directChildren.has(parentKey)) directChildren.set(parentKey, []);
            directChildren.get(parentKey).push(row);
        });
        const output = rows.map(row => {
            const phone = normalizePhone(row.telefono);
            const parentPhone = normalizePhone(row.referido_por);
            const parent = resolveReferrer(parentPhone);
            const automaticPlanAcquiredAt = apexReferralFirstPlanDate(row.historial_detallado, row.fechas_invito);
            const automaticPlanTime = apexReferralValidDate(automaticPlanAcquiredAt);
            const manualPlanTime = apexReferralValidDate(row.manual_plan_acquired_at);
            const planTime = manualPlanTime === null ? automaticPlanTime : manualPlanTime;
            const planAcquiredAt = planTime === null ? null : new Date(planTime).toISOString();
            const allChildren = directChildren.get(phoneKey(phone)) || [];
            const children = allChildren.filter(child => child.manual_status !== 'abandoned' && apexReferralHasAcquiredPlan(child));
            const referralTimes = children
                .map(child => {
                    const manualChildPlanTime = apexReferralValidDate(child.manual_plan_acquired_at);
                    return manualChildPlanTime === null
                        ? apexReferralValidDate(apexReferralFirstPlanDate(child.historial_detallado, child.fechas_invito))
                        : manualChildPlanTime;
                })
                .filter(time => time !== null);
            const latestReferralAt = referralTimes.length ? Math.max(...referralTimes) : null;
            const adjustedAt = apexReferralValidDate(row.deadline_adjusted_at);
            const adjustmentIsCurrent = adjustedAt === null || latestReferralAt === null || adjustedAt >= latestReferralAt;
            const deadlineAdjustmentDays = adjustmentIsCurrent ? (Number(row.deadline_adjust_days) || 0) : 0;
            const cycleStart = planTime === null ? null : Math.max(planTime, latestReferralAt === null ? planTime : latestReferralAt);
            const deadlineAt = cycleStart === null ? null : new Date(cycleStart + (21 + deadlineAdjustmentDays) * 24 * 60 * 60 * 1000).toISOString();
            const graceUntilTime = apexReferralValidDate(row.extra_days_until);
            return {
                id: Number(row.id),
                phone,
                name: [row.nombre, row.apellido].filter(Boolean).join(' ').trim(),
                referredBy: parent ? { id: Number(parent.id), name: [parent.nombre, parent.apellido].filter(Boolean).join(' ').trim(), phone: String(parent.telefono || '').trim() } : (parentPhone ? { id: null, name: parentPhone, phone: parentPhone } : null),
                referrerId: parent ? Number(parent.id) : null,
                target: Number(row.target) || 2,
                planAcquiredAt,
                planAcquiredAtSource: manualPlanTime === null ? (automaticPlanTime === null ? null : 'automatic') : 'manual',
                deadlineAt,
                deadlineAdjustmentDays,
                manualStatus: row.manual_status || null,
                manualStatusNote: row.manual_status_note || null,
                manualStatusInviteeId: row.manual_status_invitee_id === null || row.manual_status_invitee_id === undefined ? null : Number(row.manual_status_invitee_id),
                graceUntil: graceUntilTime === null ? null : new Date(graceUntilTime).toISOString(),
                invitees: children.map(child => ({
                    id: Number(child.id),
                    name: [child.nombre, child.apellido].filter(Boolean).join(' ').trim(),
                    phone: normalizePhone(child.telefono),
                    registeredAt: child.fecha_registro || child.created_at || null
                }))
            };
        });
        res.set('Cache-Control', 'no-store');
        res.json({ users: output });
    } catch (error) {
        console.error('Error cargando seguimiento de referidos:', error);
        res.status(500).json({ error: 'No se pudo cargar el seguimiento de referidos' });
    }
});
app.put('/api/admin/users/:id/goal', authenticate, isAdmin, async (req, res) => {
    try {
        const userId = Number(req.params.id);
        const target = Number(req.body?.target);
        if (!Number.isSafeInteger(userId) || userId < 1) return res.status(400).json({ error: 'ID de usuario inválido' });
        if (!Number.isInteger(target) || target < 1 || target > 1000) return res.status(400).json({ error: 'El objetivo debe ser un número entero entre 1 y 1000' });
        await ensureApexUserReferralGoalsSchema();
        const user = await pool.query('SELECT id FROM users WHERE id = $1', [userId]);
        if (!user.rows.length) return res.status(404).json({ error: 'Usuario no encontrado' });
        const result = await pool.query(`
            INSERT INTO apex_user_referral_goals (user_id, target, updated_at)
            VALUES ($1, $2, NOW())
            ON CONFLICT (user_id) DO UPDATE SET target = EXCLUDED.target, updated_at = NOW()
            RETURNING user_id, target
        `, [userId, target]);
        res.json({ userId: Number(result.rows[0].user_id), target: Number(result.rows[0].target) });
    } catch (error) {
        console.error('Error guardando objetivo de referidos:', error);
        res.status(500).json({ error: 'No se pudo guardar el objetivo' });
    }
});

app.put('/api/admin/users/:id/progress', authenticate, isAdmin, async (req, res) => {
    let client;
    let transactionOpen = false;
    const fail = (status, message) => Object.assign(new Error(message), { httpStatus: status });
    try {
        const userId = Number(req.params.id);
        if (!Number.isSafeInteger(userId) || userId < 1) return res.status(400).json({ error: 'ID de usuario inválido' });
        const body = req.body || {};
        const action = String(body.action || '');
        const requestKey = String(body.requestKey || '');
        if (!/^[A-Za-z0-9_-]{20,100}$/.test(requestKey)) return res.status(400).json({ error: 'Falta una clave válida para evitar duplicar el cambio' });
        const payload = { action };
        let dateValue = null;
        let deltaDays = 0;
        let statusValue = null;
        let noteValue = null;
        let inviteeId = null;
        if (action === 'adjust_time') {
            deltaDays = Number(body.deltaDays);
            if (!Number.isInteger(deltaDays) || deltaDays === 0 || Math.abs(deltaDays) > 3650) return res.status(400).json({ error: 'El ajuste debe ser un número entero válido de días' });
            payload.deltaDays = deltaDays;
        } else if (action === 'set_plan_date') {
            if (body.date !== null) {
                const dateText = String(body.date || '');
                if (!/^\d{4}-\d{2}-\d{2}$/.test(dateText)) return res.status(400).json({ error: 'La fecha debe tener formato AAAA-MM-DD' });
                const parsed = new Date(dateText + 'T12:00:00.000Z');
                if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== dateText) return res.status(400).json({ error: 'La fecha no es válida' });
                dateValue = parsed.toISOString();
            }
            payload.date = body.date === null ? null : String(body.date);
        } else if (action === 'set_status') {
            statusValue = String(body.status || '');
            const allowed = new Set(['auto', 'invitee_failed', 'missed_first', 'missed_second', 'completed', 'extra_7_days', 'abandoned', 'other']);
            if (!allowed.has(statusValue)) return res.status(400).json({ error: 'Estado no válido' });
            payload.status = statusValue;
            if (statusValue === 'invitee_failed') {
                inviteeId = Number(body.inviteeId);
                if (!Number.isSafeInteger(inviteeId) || inviteeId < 1) return res.status(400).json({ error: 'Selecciona un invitado válido' });
                payload.inviteeId = inviteeId;
            }
            if (statusValue === 'other') {
                noteValue = String(body.note || '').trim();
                if (!noteValue || noteValue.length > 500) return res.status(400).json({ error: 'Escribe una nota de hasta 500 caracteres' });
                payload.note = noteValue;
            }
        } else {
            return res.status(400).json({ error: 'Acción de seguimiento no válida' });
        }

        await ensureApexUserReferralGoalsSchema();
        client = await pool.connect();
        await client.query('BEGIN');
        transactionOpen = true;
        const userResult = await client.query('SELECT id, telefono, fechas_invito, historial_detallado FROM users WHERE id = $1 FOR UPDATE', [userId]);
        if (!userResult.rows.length) throw fail(404, 'Usuario no encontrado');
        const user = userResult.rows[0];
        await client.query('INSERT INTO apex_user_referral_goals (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING', [userId]);
        const goalResult = await client.query(`SELECT target, manual_plan_acquired_at, deadline_adjust_days, deadline_adjusted_at
            FROM apex_user_referral_goals WHERE user_id = $1 FOR UPDATE`, [userId]);
        const goal = goalResult.rows[0];
        const insertAction = await client.query(`INSERT INTO apex_user_referral_actions (request_key, user_id, action, payload)
            VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT (request_key) DO NOTHING RETURNING request_key`,
            [requestKey, userId, action, JSON.stringify(payload)]);
        if (!insertAction.rows.length) {
            const prior = await client.query(`SELECT user_id, action, payload = $2::jsonb AS same_payload
                FROM apex_user_referral_actions WHERE request_key = $1`, [requestKey, JSON.stringify(payload)]);
            await client.query('COMMIT');
            transactionOpen = false;
            if (prior.rows.length && Number(prior.rows[0].user_id) === userId && prior.rows[0].action === action && prior.rows[0].same_payload) {
                return res.json({ ok: true, duplicate: true });
            }
            return res.status(409).json({ error: 'La clave de solicitud ya fue usada para otro cambio' });
        }

        if (action === 'adjust_time') {
            const automaticStart = apexReferralFirstPlanDate(user.historial_detallado, user.fechas_invito);
            const hasPlanDate = apexReferralValidDate(goal.manual_plan_acquired_at) !== null || automaticStart !== null;
            if (!hasPlanDate) throw fail(400, 'Primero registra la fecha de ingreso al plan para poder ajustar el plazo');
            const latestResult = await client.query(`SELECT MAX(child.fecha_registro) AS latest_referral_at
                FROM users child
                LEFT JOIN apex_user_referral_goals child_goal ON child_goal.user_id = child.id
                WHERE TRIM(COALESCE($1, '')) <> ''
                  AND TRIM(COALESCE(child.referido_por, '')) = TRIM(COALESCE($1, ''))
                  AND COALESCE(child_goal.manual_status, '') <> 'abandoned'`, [user.telefono]);
            const latestReferralAt = apexReferralValidDate(latestResult.rows[0]?.latest_referral_at);
            const adjustedAt = apexReferralValidDate(goal.deadline_adjusted_at);
            let currentAdjustment = Number(goal.deadline_adjust_days) || 0;
            if (adjustedAt !== null && latestReferralAt !== null && latestReferralAt > adjustedAt) currentAdjustment = 0;
            const nextAdjustment = currentAdjustment + deltaDays;
            if (Math.abs(nextAdjustment) > 3650) throw fail(400, 'El ajuste total no puede superar 10 años');
            await client.query(`UPDATE apex_user_referral_goals
                SET deadline_adjust_days = $2, deadline_adjusted_at = NOW(), updated_at = NOW()
                WHERE user_id = $1`, [userId, nextAdjustment]);
        } else if (action === 'set_plan_date') {
            await client.query(`UPDATE apex_user_referral_goals
                SET manual_plan_acquired_at = $2::timestamptz, deadline_adjust_days = 0,
                    deadline_adjusted_at = NULL, updated_at = NOW()
                WHERE user_id = $1`, [userId, dateValue]);
        } else {
            if (statusValue === 'invitee_failed') {
                const directInvitee = await client.query(`SELECT u.id
                    FROM users u
                    LEFT JOIN apex_user_referral_goals g ON g.user_id = u.id
                    WHERE u.id = $1
                      AND TRIM(COALESCE(u.referido_por, '')) = TRIM(COALESCE($2, ''))
                      AND COALESCE(g.manual_status, '') <> 'abandoned'`, [inviteeId, user.telefono]);
                if (!directInvitee.rows.length) throw fail(400, 'El usuario seleccionado ya no es un invitado activo directo');
            }
            if (statusValue === 'abandoned') {
                await client.query(`UPDATE apex_user_referral_goals
                    SET manual_status = NULL, manual_status_note = NULL, manual_status_invitee_id = NULL,
                        extra_days_until = NULL, updated_at = NOW()
                    WHERE manual_status = 'invitee_failed' AND manual_status_invitee_id = $1`, [userId]);
            }
            await client.query(`UPDATE apex_user_referral_goals
                SET manual_status = $2, manual_status_note = $3, manual_status_invitee_id = $4,
                    extra_days_until = CASE WHEN $2 = 'extra_7_days' THEN NOW() + INTERVAL '7 days' ELSE NULL END,
                    updated_at = NOW()
                WHERE user_id = $1`, [
                userId,
                statusValue === 'auto' ? null : statusValue,
                statusValue === 'other' ? noteValue : null,
                statusValue === 'invitee_failed' ? inviteeId : null
            ]);
        }
        await client.query('COMMIT');
        transactionOpen = false;
        res.set('Cache-Control', 'no-store');
        return res.json({ ok: true, userId: userId, action: action });
    } catch (error) {
        if (client && transactionOpen) {
            try { await client.query('ROLLBACK'); } catch (_) { }
        }
        if (error.httpStatus) return res.status(error.httpStatus).json({ error: error.message });
        console.error('Error actualizando seguimiento de referidos:', error);
        return res.status(500).json({ error: 'No se pudo actualizar el seguimiento' });
    } finally {
        if (client) client.release();
    }
});

// ============================================================
// CONFIGURACIÓN PÚBLICA PARA USUARIOS AUTENTICADOS
// ============================================================
app.get('/api/config/withdrawal', authenticate, async (req, res) => {
    try {
        await ensureTaskColumns();
        const result = await pool.query('SELECT minimo_retiro, comision_retiro_porcentaje, telegram_soporte_url FROM configuracion WHERE id = 1');
        const row = result.rows[0] || {};
        res.json({ minimo_retiro: Number(row.minimo_retiro ?? 10), comision_retiro_porcentaje: Number(row.comision_retiro_porcentaje ?? 23), telegram_soporte_url: String(row.telegram_soporte_url || '') });
    } catch (error) {
        console.error('Error leyendo configuración de retiro:', error.message);
        res.status(500).json({ error: 'No se pudo cargar la configuración de retiro' });
    }
});
app.get('/api/config/support', async (req, res) => {
    try {
        await ensureTaskColumns();
        const result = await pool.query('SELECT telegram_soporte_url FROM configuracion WHERE id = 1');
        res.json({ telegram_soporte_url: String(result.rows[0]?.telegram_soporte_url || '') });
    } catch (error) {
        console.error('Error leyendo soporte de Telegram:', error.message);
        res.status(500).json({ error: 'No se pudo cargar el contacto de soporte' });
    }
});
// ============================================================
// ADMIN - CONFIGURACIÓN
// ============================================================
app.get('/api/admin/config', ...requireSuperAdmin, async (req, res) => {
    try {
        await ensureTaskColumns();
        // Verificar que la tabla existe
        await pool.query(`
            CREATE TABLE IF NOT EXISTS configuracion (
                id SERIAL PRIMARY KEY,
                tiempo_produccion INTEGER DEFAULT 10,
                puntos_por_codigo INTEGER DEFAULT 10,
                minimo_retiro NUMERIC(18,6) DEFAULT 10,
                comision_retiro_porcentaje NUMERIC(8,4) DEFAULT 23,
                telegram_soporte_url TEXT DEFAULT '',
                updated_at TIMESTAMP DEFAULT NOW()
            )
        `);
        
        const result = await pool.query('SELECT * FROM configuracion LIMIT 1');
        if (result.rows.length === 0) {
            await pool.query(
                `INSERT INTO configuracion (tiempo_produccion, puntos_por_codigo, puntos_por_plan) VALUES (10, 10, '{"Temporal":5,"Trader":8,"Analista":13,"Gestor":17,"Master":27,"Elite":42}'::jsonb)`
            );
            return res.json({ tiempo_produccion: 10, puntos_por_codigo: 10, puntos_por_plan: { Temporal: 5, Trader: 8, Analista: 13, Gestor: 17, Master: 27, Elite: 42 }, minimo_retiro: 10, comision_retiro_porcentaje: 23, telegram_soporte_url: '' });
        }
        res.json({
            tiempo_produccion: result.rows[0].tiempo_produccion || 10,
            puntos_por_codigo: result.rows[0].puntos_por_codigo || 10,
            minimo_retiro: Number(result.rows[0].minimo_retiro ?? 10),
            comision_retiro_porcentaje: Number(result.rows[0].comision_retiro_porcentaje ?? 23),
            telegram_soporte_url: String(result.rows[0].telegram_soporte_url || ''),
            puntos_por_plan: result.rows[0].puntos_por_plan || { Temporal: 5, Trader: 8, Analista: 13, Gestor: 17, Master: 27, Elite: 42 }
        });
    } catch (error) {
        console.error('Error al obtener configuración:', error);
        res.status(500).json({ error: 'Error en el servidor' });
    }
});

app.put('/api/admin/config', ...requireSuperAdmin, async (req, res) => {
    try {
        await ensureTaskColumns();
        const { tiempo_produccion, puntos_por_codigo, puntos_por_plan, minimo_retiro, comision_retiro_porcentaje, telegram_soporte_url } = req.body;
        
        // Verificar que la tabla existe
        await pool.query(`
            CREATE TABLE IF NOT EXISTS configuracion (
                id SERIAL PRIMARY KEY,
                tiempo_produccion INTEGER DEFAULT 10,
                puntos_por_codigo INTEGER DEFAULT 10,
                minimo_retiro NUMERIC(18,6) DEFAULT 10,
                comision_retiro_porcentaje NUMERIC(8,4) DEFAULT 23,
                telegram_soporte_url TEXT DEFAULT '',
                updated_at TIMESTAMP DEFAULT NOW()
            )
        `);
        
        // Insertar o actualizar, conservando valores omitidos por el formulario.
        const actual = await pool.query('SELECT tiempo_produccion, puntos_por_codigo, puntos_por_plan, minimo_retiro, comision_retiro_porcentaje, telegram_soporte_url FROM configuracion WHERE id = 1');
        const previo = actual.rows[0] || {};
        const puntosFuente = puntos_por_plan && typeof puntos_por_plan === 'object' ? puntos_por_plan : (previo.puntos_por_plan || {});
        const puntosPlanFinal = { Temporal: Math.max(0, Number(puntosFuente.Temporal ?? 5) || 0), Trader: Math.max(0, Number(puntosFuente.Trader ?? 8) || 0), Analista: Math.max(0, Number(puntosFuente.Analista ?? 13) || 0), Gestor: Math.max(0, Number(puntosFuente.Gestor ?? 17) || 0), Master: Math.max(0, Number(puntosFuente.Master ?? 27) || 0), Elite: Math.max(0, Number(puntosFuente.Elite ?? 42) || 0) };
        const tiempoFinal = Number(tiempo_produccion) > 0 ? Number(tiempo_produccion) : Number(previo.tiempo_produccion ?? 10);
        const puntosFinal = Number(puntos_por_codigo) > 0 ? Number(puntos_por_codigo) : Number(previo.puntos_por_codigo ?? 10);
        const minimoFinal = minimo_retiro !== undefined && Number(minimo_retiro) >= 0 ? Number(minimo_retiro) : Number(previo.minimo_retiro ?? 10);
        const comisionFinal = comision_retiro_porcentaje !== undefined && Number(comision_retiro_porcentaje) >= 0 && Number(comision_retiro_porcentaje) <= 100 ? Number(comision_retiro_porcentaje) : Number(previo.comision_retiro_porcentaje ?? 23);
        let telegramFinal;
        try {
            telegramFinal = normalizarEnlaceTelegram(telegram_soporte_url !== undefined ? telegram_soporte_url : previo.telegram_soporte_url);
        } catch (validationError) {
            return res.status(400).json({ error: validationError.message });
        }
        await pool.query(
                        `INSERT INTO configuracion (id, tiempo_produccion, puntos_por_codigo, minimo_retiro, comision_retiro_porcentaje, telegram_soporte_url, puntos_por_plan, updated_at) 
             VALUES (1, $1, $2, $3, $4, $5, $6, NOW()) 
             ON CONFLICT (id) DO UPDATE 
             SET tiempo_produccion = $1, puntos_por_codigo = $2, minimo_retiro = $3, comision_retiro_porcentaje = $4, telegram_soporte_url = $5, puntos_por_plan = $6, updated_at = NOW()`,
            [tiempoFinal, puntosFinal, minimoFinal, comisionFinal, telegramFinal, JSON.stringify(puntosPlanFinal)]
        );
        res.json({ message: 'Configuración actualizada', puntos_por_plan: puntosPlanFinal, minimo_retiro: minimoFinal, comision_retiro_porcentaje: comisionFinal, telegram_soporte_url: telegramFinal });
    } catch (error) {
        console.error('Error al guardar configuración:', error);
        res.status(500).json({ error: 'Error en el servidor' });
    }
});

// ============================================================
// ADMIN - CÓDIGOS
// ============================================================
app.get('/api/admin/codes', authenticate, isAdmin, async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM codigos ORDER BY created_at DESC LIMIT 100');
        res.json(result.rows);
    } catch (error) {
        console.error('Error al obtener códigos:', error);
        res.status(500).json({ error: 'Error en el servidor' });
    }
});

app.post('/api/admin/codes', authenticate, isAdmin, async (req, res) => {
    try {
        const { codigo, puntos, estado, fechaExpiracion } = req.body;
        
        const result = await pool.query(
            `INSERT INTO codigos (codigo, puntos, estado, created_at, fecha_expiracion) 
             VALUES ($1, $2, $3, NOW(), $4) RETURNING *`,
            [codigo, puntos || 10, estado || 'disponible', fechaExpiracion || new Date(Date.now() + 3600000).toISOString()]
        );
        
        res.json({ message: 'Código creado', codigo: result.rows[0] });
    } catch (error) {
        console.error('Error al crear código:', error);
        res.status(500).json({ error: 'Error en el servidor' });
    }
});

// ✅ NUEVA RUTA: Actualizar un código (marcar como usado)
app.put('/api/admin/codes/:id', authenticate, isAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const { estado, usuario_uso, fecha_uso } = req.body;
        
        const result = await pool.query(
            `UPDATE codigos SET 
                estado = COALESCE($1, estado),
                usuario_uso = COALESCE($2, usuario_uso),
                fecha_uso = COALESCE($3, fecha_uso)
             WHERE id = $4 RETURNING *`,
            [estado, usuario_uso, fecha_uso, id]
        );
        
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Código no encontrado' });
        }
        
        res.json({ message: 'Código actualizado', codigo: result.rows[0] });
    } catch (error) {
        console.error('Error al actualizar código:', error);
        res.status(500).json({ error: 'Error en el servidor' });
    }
});

// Actualizar usuario (admin)
app.put('/api/admin/user/:id', authenticate, isAdmin, async (req, res) => {
    try {
        const token = req.headers.authorization?.split(' ')[1];
        if (!token) {
            return res.status(401).json({ error: 'Token no proporcionado' });
        }
        
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        const adminCheck = await pool.query(
            'SELECT es_admin FROM users WHERE id = $1',
            [decoded.userId]
        );
        
        if (!adminCheck.rows[0]?.es_admin) {
            return res.status(403).json({ error: 'Acceso denegado' });
        }
        
        await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS comision_retiro_porcentaje NUMERIC(8,4) DEFAULT NULL');
        const userId = req.params.id;
        const updates = { ...req.body };
        if (Object.prototype.hasOwnProperty.call(updates, 'referido_por')) {
            const referral = updates.referido_por == null ? '' : String(updates.referido_por).trim();
            if (!referral) {
                updates.referido_por = null;
            } else {
                const referrer = await pool.query(
                    'SELECT id, telefono FROM users WHERE id <> $1 AND (telefono = $2 OR codigo_referido = $2) LIMIT 1',
                    [userId, referral]
                );
                if (!referrer.rows[0]) {
                    return res.status(400).json({ error: 'El invitador seleccionado no existe o no es válido' });
                }
                updates.referido_por = referrer.rows[0].telefono;
            }
        }
        if (Object.prototype.hasOwnProperty.call(updates, 'comision_retiro_porcentaje')) {
            if (updates.comision_retiro_porcentaje === '' || updates.comision_retiro_porcentaje === null) updates.comision_retiro_porcentaje = null;
            else {
                const pct = Number(updates.comision_retiro_porcentaje);
                if (!Number.isFinite(pct) || pct < 0 || pct > 100) return res.status(400).json({error:'El porcentaje debe estar entre 0 y 100'});
                updates.comision_retiro_porcentaje = pct;
            }
        }
        if (updates.password) { updates.password_hash = await bcrypt.hash(String(updates.password), 10); delete updates.password; }
        if (updates.password_retiro) { updates.password_retiro_hash = await bcrypt.hash(String(updates.password_retiro), 10); delete updates.password_retiro; }
        
        const fields = [];
        const values = [];
        let paramCount = 1;
        
        // ✅ AGREGAR 'codigos_usados_hoy' y 'ultimo_reinicio_codigos'
        for (const [key, value] of Object.entries(updates)) {
            const camposPermitidos = ['balance', 'puntos', 'plan', 'cuenta_habilitada', 'produccion_pausada', 
                'ruleta_usos', 'cofres_usos', 'dados_usos', 'premio_ruleta', 'premio_cofre', 'premio_dados', 
                'nivel_autorizado', 'nombre', 'apellido', 'username', 'telefono', 'password_hash', 'password_retiro_hash', 'direccion_retiro', 'plan_amount', 'daily_earnings', 'codigos_usados_hoy', 'ultimo_reinicio_codigos',
                'tareas_asignadas', 'tareas_completadas_hoy', 'ultima_fecha_tareas',
                'racha_dias', 'cobro_tareas_fecha', 'cobro_tareas_monto', 'historial',
                'canjes_realizados', 'cupones_asignados', 'logros_asignados', 'logros_reclamados',
                'referidos', 'referido_por', 'fechas_invito', 'historial_detallado', 'direccion_retiro',
                'nombre', 'apellido', 'password_hash', 'password_retiro_hash', 'plan_amount', 'daily_earnings',
                'comision_retiro_porcentaje', 'es_admin', 'es_super_admin', 'total_ganado', 'ganado_semanal', 'ganado_semanal_inicio'];
            if (camposPermitidos.includes(key)) {
                fields.push(`${key} = $${paramCount}`);
                if (typeof value === 'object' && value !== null) {
                    values.push(JSON.stringify(value));
                } else {
                    values.push(value);
                }
                paramCount++;
            }
        }
        
        if (fields.length === 0) {
            return res.status(400).json({ error: 'No hay datos para actualizar' });
        }
        
        values.push(userId);
        const query = `UPDATE users SET ${fields.join(', ')} WHERE id = $${paramCount} RETURNING *`;
        
        const result = await pool.query(query, values);
        const savedUser = result.rows[0];
        res.json({ message: 'Usuario actualizado', user: publicUserData(savedUser) });
        
    } catch (error) {
        console.error('Error al actualizar usuario:', error);
        res.status(500).json({ error: 'Error en el servidor' });
    }
});


// ============================================================
// ASIGNAR ACTIVIDADES A USUARIO CON PLAN ACTIVO
// ============================================================
app.put('/api/admin/user/:id/activities', authenticate, isAdmin, async (req, res) => {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const token = req.headers.authorization?.split(' ')[1];
        if (!token) { await client.query('ROLLBACK'); return res.status(401).json({ error: 'Token no proporcionado' }); }
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        const admin = await pool.query('SELECT es_admin FROM users WHERE id = $1', [decoded.userId]);
        if (!admin.rows[0]?.es_admin) { await client.query('ROLLBACK'); return res.status(403).json({ error: 'Acceso denegado' }); }
        const id = req.params.id;
        await pool.query(`ALTER TABLE users
            ADD COLUMN IF NOT EXISTS ruleta_usos INTEGER DEFAULT 0,
            ADD COLUMN IF NOT EXISTS cofres_usos INTEGER DEFAULT 0,
            ADD COLUMN IF NOT EXISTS dados_usos INTEGER DEFAULT 0,
            ADD COLUMN IF NOT EXISTS premio_ruleta NUMERIC DEFAULT 0,
            ADD COLUMN IF NOT EXISTS premio_cofre NUMERIC DEFAULT 0,
            ADD COLUMN IF NOT EXISTS premio_dados NUMERIC DEFAULT 0`);
        const current = await client.query('SELECT * FROM users WHERE id::text=$1 OR telefono=$1 LIMIT 1 FOR UPDATE', [id]);
        if (!current.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Usuario no encontrado' }); }
        const existing = current.rows[0];
        const valueOrExisting = (key, fallback) => Object.prototype.hasOwnProperty.call(req.body, key) ? req.body[key] : fallback;
        const values = [
            Math.max(0, Math.floor(Number(valueOrExisting('ruleta_usos', existing.ruleta_usos)) || 0)),
            Math.max(0, Math.floor(Number(valueOrExisting('cofres_usos', existing.cofres_usos)) || 0)),
            Math.max(0, Math.floor(Number(valueOrExisting('dados_usos', existing.dados_usos)) || 0)),
            Math.max(0, Number(valueOrExisting('premio_ruleta', existing.premio_ruleta)) || 0),
            Math.max(0, Number(valueOrExisting('premio_cofre', existing.premio_cofre)) || 0),
            Math.max(0, Number(valueOrExisting('premio_dados', existing.premio_dados)) || 0),
            existing.id
        ];
        const result = await client.query(`UPDATE users SET ruleta_usos=$1, cofres_usos=$2, dados_usos=$3,
            premio_ruleta=$4, premio_cofre=$5, premio_dados=$6 WHERE id=$7 RETURNING *`, values);
        if (!result.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Usuario no encontrado' }); }
        await client.query('COMMIT');
        res.json({ message: 'Actividades asignadas', user: result.rows[0] });
    } catch (error) {
        try { await client.query('ROLLBACK'); } catch (_) {}
        console.error('Error asignando actividades:', error);
        res.status(500).json({ error: 'No se pudieron guardar las actividades' });
    } finally { client.release(); }
});

// ============================================================
// ELIMINAR USUARIO (ADMIN)
// ============================================================
app.delete('/api/admin/user/:id', authenticate, isAdmin, async (req, res) => {
    let client;
    try {
        const token = req.headers.authorization?.split(' ')[1];
        if (!token) {
            return res.status(401).json({ error: 'Token no proporcionado' });
        }

        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        const adminCheck = await pool.query(
            'SELECT es_admin FROM users WHERE id = $1',
            [decoded.userId]
        );

        if (!adminCheck.rows[0]?.es_admin) {
            return res.status(403).json({ error: 'Acceso denegado' });
        }

        const userId = req.params.id;

        // Verificar que no estemos eliminando al propio admin
        if (parseInt(userId) === decoded.userId) {
            return res.status(400).json({ error: 'No puedes eliminarte a ti mismo' });
        }

        client = await pool.connect();
        await client.query('BEGIN');
        // Los depósitos tienen una referencia a users sin borrado en cascada.
        await client.query('DELETE FROM polygon_deposits WHERE user_id = $1', [userId]);
        const result = await client.query(
            'DELETE FROM users WHERE id = $1 RETURNING *',
            [userId]
        );

        if (result.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Usuario no encontrado' });
        }

        await client.query('COMMIT');
        res.json({ message: 'Usuario eliminado', user: result.rows[0] });

    } catch (error) {
        if (client) {
            try { await client.query('ROLLBACK'); } catch (_) {}
        }
        console.error('Error al eliminar usuario:', error);
        res.status(500).json({ error: 'Error en el servidor' });
    } finally {
        if (client) client.release();
    }
});


// ============================================================
// COMANDOS TRANSACCIONALES DEL SISTEMA APEX
// ============================================================
const PLANES_APEX = {
    Temporal: { amount: 200, daily: 5 },
    Trader: { amount: 300, daily: 8 },
    Analista: { amount: 500, daily: 13 },
    Gestor: { amount: 800, daily: 17, comingSoon: true },
    Master: { amount: 1200, daily: 27, comingSoon: true },
    Elite: { amount: 1800, daily: 42, comingSoon: true }
};

function gananciaDiariaOficial(row) {
    const nombre = String(row?.plan || '').trim().toLowerCase();
    const porNombre = Object.keys(PLANES_APEX).find(plan => plan.toLowerCase() === nombre);
    if (porNombre) return PLANES_APEX[porNombre].daily;
    const monto = Number(row?.plan_amount || 0);
    const porMonto = Object.keys(PLANES_APEX).find(plan => PLANES_APEX[plan].amount === monto);
    return porMonto ? PLANES_APEX[porMonto].daily : Number(row?.daily_earnings || 0);
}

async function normalizarGananciasDiariasUsuarios() {
    try {
        const result = await pool.query(`
            UPDATE users
            SET daily_earnings = CASE
                WHEN LOWER(TRIM(COALESCE(plan, ''))) = 'temporal' OR plan_amount = 200 THEN 5
                WHEN LOWER(TRIM(COALESCE(plan, ''))) = 'trader' OR plan_amount = 300 THEN 8
                WHEN LOWER(TRIM(COALESCE(plan, ''))) = 'analista' OR plan_amount = 500 THEN 13
                WHEN LOWER(TRIM(COALESCE(plan, ''))) = 'gestor' OR plan_amount = 800 THEN 17
                WHEN LOWER(TRIM(COALESCE(plan, ''))) = 'master' OR plan_amount = 1200 THEN 27
                WHEN LOWER(TRIM(COALESCE(plan, ''))) = 'elite' OR plan_amount = 1800 THEN 42
                ELSE daily_earnings
            END
            WHERE LOWER(TRIM(COALESCE(plan, ''))) IN ('temporal','trader','analista','gestor','master','elite')
               OR plan_amount IN (200,300,500,800,1200,1800)
        `);
        console.log(`Ganancias diarias normalizadas: ${result.rowCount} usuario(s)`);
    } catch (error) {
        console.error('No se pudieron normalizar las ganancias diarias:', error.message);
    }
}
normalizarGananciasDiariasUsuarios();

async function registrarMovimiento(client, userId, tipo, monto, concepto, metadata = {}) {
    const r = await client.query('SELECT historial_detallado FROM users WHERE id = $1 FOR UPDATE', [userId]);
    const historial = Array.isArray(r.rows[0]?.historial_detallado) ? r.rows[0].historial_detallado : [];
    historial.push({ tipo, monto: Number(monto || 0), concepto, fecha: new Date().toISOString(), estado: 'aprobado', ...metadata });
    return historial;
}

app.post('/api/admin/user/:id/balance', authenticate, isAdmin, async (req, res) => {
    const client = await pool.connect();
    try {
        const delta = Number(req.body.delta);
        if (!Number.isFinite(delta) || delta === 0) return res.status(400).json({ error: 'El ajuste de saldo debe ser un número distinto de cero' });
        await client.query('BEGIN');
        const current = await client.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [req.params.id]);
        if (!current.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Usuario no encontrado' }); }
        const oldBalance = Number(current.rows[0].balance || 0);
        const newBalance = oldBalance + delta;
        if (newBalance < 0) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'El saldo no puede quedar negativo' }); }
        // Un saldo agregado por administración cuenta como ingreso acreditado;
        // usar "ganancia" mantiene sincronizados historial, total y semana.
        const tipoMovimiento = delta > 0 ? 'ganancia' : 'admin_saldo_retirado';
        const history = await registrarMovimiento(client, req.params.id, tipoMovimiento, delta, req.body.concepto || 'Ajuste administrativo', { adminId: req.userId, origen: delta > 0 ? 'admin_saldo_agregado' : 'admin_saldo_retirado' });
        const updated = await client.query('UPDATE users SET balance = $1, historial_detallado = $2 WHERE id = $3 RETURNING *', [newBalance, JSON.stringify(history), req.params.id]);
        const reconciled = await reconciliarAcumulados(req.params.id, client);
        await client.query('COMMIT');
        try { await crearNotificacion({ userId: req.params.id, tipo: 'saldo', titulo: delta > 0 ? 'Saldo agregado por administración' : 'Saldo ajustado por administración', descripcion: `${delta > 0 ? '+' : ''}${delta.toFixed(2)} USDT. ${req.body.concepto || 'Ajuste administrativo'}`, accion: 'informativa', entidadId: `saldo:${req.userId}:${Date.now()}`, metadata: { delta, adminId: req.userId, oldBalance, newBalance } }); } catch (notificationError) { console.error('No se pudo crear notificación de saldo:', notificationError.message); }
        res.json({ message: 'Saldo actualizado', user: reconciled || updated.rows[0], oldBalance, newBalance });
    } catch (error) { await client.query('ROLLBACK'); console.error(error); res.status(500).json({ error: 'No se pudo actualizar el saldo' }); } finally { client.release(); }
});

app.post('/api/admin/user/:id/points', authenticate, isAdmin, async (req, res) => {
    const client = await pool.connect();
    try {
        const delta = Number(req.body.delta);
        if (!Number.isFinite(delta) || delta === 0) return res.status(400).json({ error: 'El ajuste de puntos debe ser un número distinto de cero' });
        await client.query('BEGIN');
        const current = await client.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [req.params.id]);
        if (!current.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Usuario no encontrado' }); }
        const oldPoints = Number(current.rows[0].puntos || 0);
        const newPoints = oldPoints + delta;
        if (newPoints < 0) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Los puntos no pueden quedar negativos' }); }
        const history = await registrarMovimiento(client, req.params.id, delta > 0 ? 'admin_puntos_agregados' : 'admin_puntos_retirados', 0, req.body.concepto || 'Ajuste de puntos', { puntos: delta, adminId: req.userId });
        const updated = await client.query('UPDATE users SET puntos = $1, historial_detallado = $2 WHERE id = $3 RETURNING *', [newPoints, JSON.stringify(history), req.params.id]);
        await client.query('COMMIT');
        try { await crearNotificacion({ userId: req.params.id, tipo: 'puntos', titulo: delta > 0 ? 'Puntos agregados por administración' : 'Puntos ajustados por administración', descripcion: `${delta > 0 ? '+' : ''}${delta} puntos. ${req.body.concepto || 'Ajuste administrativo'}`, accion: 'informativa', entidadId: `puntos:${req.userId}:${Date.now()}`, metadata: { delta, adminId: req.userId, oldPoints, newPoints } }); } catch (notificationError) { console.error('No se pudo crear notificación de puntos:', notificationError.message); }
        res.json({ message: 'Puntos actualizados', user: updated.rows[0], oldPoints, newPoints });
    } catch (error) { await client.query('ROLLBACK'); console.error(error); res.status(500).json({ error: 'No se pudieron actualizar los puntos' }); } finally { client.release(); }
});

app.post('/api/user/withdraw', authenticate, async (req, res) => {
    const { amount, password, address } = req.body || {};
    const value = Number(amount);
    const withdrawalPassword = String(password ?? '').trim();
    if (!Number.isFinite(value) || value <= 0) return res.status(400).json({error:'El monto debe ser mayor que cero'});
    if (!/^[0-9]{6}$/.test(withdrawalPassword)) return res.status(400).json({error:'La contraseña de retiro debe contener exactamente 6 dígitos'});
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS comision_retiro_porcentaje NUMERIC(8,4) DEFAULT NULL');
        const q = await client.query('SELECT * FROM users WHERE id=$1 FOR UPDATE',[req.userId]);
        if (!q.rows.length) throw new Error('Usuario no encontrado');
        const u=q.rows[0];
        const userHistory=Array.isArray(u.historial)?u.historial:[];
        const pendingWithdrawal=userHistory.find(function(item){
            const kind=String(item && (item.type || item.tipo) || '').toLowerCase();
            const status=String(item && (item.status || item.estado) || '').toLowerCase();
            return kind==='retiro' && status==='pendiente';
        });
        if(pendingWithdrawal){
            await client.query('ROLLBACK');
            return res.status(409).json({error:'Ya tienes un retiro pendiente. Podrás solicitar otro cuando el administrador lo apruebe o lo rechace.'});
        }
        const stored=u.password_retiro_hash || u.password_retiro;
        const valid=stored ? (String(stored).startsWith('$2') ? await bcrypt.compare(withdrawalPassword,String(stored)) : withdrawalPassword===String(stored).trim()) : false;
        if (!valid) { await client.query('ROLLBACK'); return res.status(401).json({error:'Contraseña incorrecta'}); }
        const configResult = await client.query('SELECT minimo_retiro, comision_retiro_porcentaje FROM configuracion WHERE id = 1');
        const config = configResult.rows[0] || {};
        const minimoRetiro = Number(config.minimo_retiro ?? 10);
        const comisionGeneral = Number(config.comision_retiro_porcentaje ?? 23);
        const comisionIndividual = u.comision_retiro_porcentaje == null ? NaN : Number(u.comision_retiro_porcentaje);
        const comisionPorcentaje = Number.isFinite(comisionIndividual) && comisionIndividual >= 0 && comisionIndividual <= 100 ? comisionIndividual : comisionGeneral;
        if (value < minimoRetiro) { await client.query('ROLLBACK'); return res.status(400).json({error:`El retiro mínimo es de ${minimoRetiro.toFixed(2)} USDT0`}); }
        const addr=String(address || u.direccion_retiro || '');
        if (!addr.startsWith('0x')) { await client.query('ROLLBACK'); return res.status(400).json({error:'Dirección de retiro no configurada'}); }
        if (Number(u.balance||0) < value) { await client.query('ROLLBACK'); return res.status(400).json({error:'Saldo insuficiente'}); }
        const commission=value*(comisionPorcentaje/100), net=value-commission, item={type:'retiro',amount:value,commission,commissionPercentage:comisionPorcentaje,netAmount:net,date:new Date().toISOString(),status:'pendiente',address:addr};
        const hist=Array.isArray(u.historial)?u.historial:[]; hist.push(item);
        const detail=Array.isArray(u.historial_detallado)?u.historial_detallado:[]; detail.push({tipo:'retiro',concepto:'Retiro de $'+value.toFixed(2),monto:value,comision:commission,neto:net,fecha:item.date,estado:'pendiente'});
        const updated=await client.query('UPDATE users SET balance=balance-$1,historial=$2,historial_detallado=$3 WHERE id=$4 RETURNING *',[value,JSON.stringify(hist),JSON.stringify(detail),req.userId]);
        await client.query('COMMIT'); res.json({message:'Solicitud de retiro enviada',user:publicUserData(updated.rows[0]),comisionPorcentaje,commission,net});
    } catch(e) { try{await client.query('ROLLBACK')}catch{}; console.error('Error retiro:',e); res.status(500).json({error:'Error en el servidor'}); } finally { client.release(); }
});

app.post('/api/user/plan/purchase', authenticate, async (req, res) => {
    await ensureApexPlansV2();
    const requestedName = String(req.body?.plan || '').trim();
    if (!requestedName) return res.status(400).json({ error: 'Debes seleccionar un plan' });
    const catalog = await apexReadCatalog();
    const base = (catalog.base || []).filter(x => x.visible !== false && !x.agotado)
        .slice().sort((a, b) => Number(a.position || 0) - Number(b.position || 0));
    const planIndex = base.findIndex(x => String(x.name).toLowerCase() === requestedName.toLowerCase());
    if (planIndex < 0) return res.status(400).json({ error: 'Este plan no está disponible actualmente' });
    const plan = base[planIndex];
    const targetRank = planIndex + 1;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const current = await client.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [req.userId]);
        if (!current.rows.length) throw new Error('Usuario no encontrado');
        const u = current.rows[0];
        const currentName = String(u.plan || '').trim();
        const currentIndex = base.findIndex(x => String(x.name).toLowerCase() === currentName.toLowerCase());
        const currentRank = currentIndex >= 0 ? currentIndex + 1 : 0;
        if (currentName && currentName.toLowerCase() !== 'sin plan' && currentName.toLowerCase() !== 'ninguno') {
            if (planIndex <= currentIndex) throw new Error('Ya tienes este plan o uno superior');
            if (targetRank !== currentRank + 1) throw new Error('Debes subir al siguiente nivel en orden');
            if (Number(u.nivel_autorizado || 0) < targetRank) {
                const history = Array.isArray(u.historial_detallado) ? u.historial_detallado : [];
                const pending = history.find(x => x && x.tipo === 'plan_autorizacion' && x.estado === 'pendiente' && Number(x.nivelSolicitado) === targetRank);
                if (pending) {
                    await client.query('ROLLBACK');
                    return res.status(202).json({ message: 'Solicitud de autorización pendiente', pending: true, status: 'pending_authorization', plan });
                }
                history.push({ tipo: 'plan_autorizacion', concepto: 'Solicitud de autorización: ' + plan.name, plan: plan.name, nivelSolicitado: targetRank, fecha: new Date().toISOString(), estado: 'pendiente' });
                const requested = await client.query('UPDATE users SET historial_detallado = $1::jsonb WHERE id = $2 RETURNING *', [JSON.stringify(history), req.userId]);
                await client.query('COMMIT');
                return res.status(202).json({ message: 'Solicitud de autorización enviada', pending: true, status: 'pending_authorization', user: requested.rows[0], plan });
            }
        } else if (targetRank !== 1) {
            await client.query('ROLLBACK');
            return res.status(403).json({ error: 'Primero debes adquirir el plan inicial: ' + base[0].name });
        }
        const amount = Math.max(0, Number(plan.amount || 0));
        const balance = Number(u.balance || 0);
        if (balance < amount) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Saldo insuficiente' }); }
        const history = await registrarMovimiento(client, req.userId, 'compra_plan', -amount, 'Compra del plan ' + plan.name, { plan: plan.name });
        const updated = await client.query('UPDATE users SET balance = $1, plan = $2, plan_amount = $3, daily_earnings = $4, nivel_autorizado = 0, historial_detallado = $5 WHERE id = $6 RETURNING *', [balance - amount, plan.name, amount, Number(plan.daily || 0), JSON.stringify(history), req.userId]);
        await apexGrantPlatformAccess(client, req.userId, 365);
        await client.query('COMMIT');
        res.json({ message: 'Plan adquirido', user: updated.rows[0], plan });
    } catch (error) { try { await client.query('ROLLBACK'); } catch (_) {} console.error(error); res.status(error.message?.includes('autorización') || error.message?.includes('siguiente') || error.message?.includes('Primero') ? 403 : 400).json({ error: error.message || 'No se pudo adquirir el plan' }); } finally { client.release(); }
});

app.post('/api/admin/user/:id/pause', authenticate, isAdmin, async (req, res) => {
    const paused = req.body.paused !== false;
    const result = await pool.query('UPDATE users SET produccion_pausada = $1 WHERE id = $2 RETURNING *', [paused, req.params.id]);
    if (!result.rows.length) return res.status(404).json({ error: 'Usuario no encontrado' });
    res.json({ message: paused ? 'Usuario pausado' : 'Usuario reanudado', user: result.rows[0] });
});

app.post('/api/admin/user/:id/authorize-plan', authenticate, isAdmin, async (req, res) => {
    const action = String(req.body?.action || '').toLowerCase();
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const q = await client.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [req.params.id]);
        if (!q.rows.length) throw new Error('Usuario no encontrado');
        const u = q.rows[0];
        const history = Array.isArray(u.historial_detallado) ? u.historial_detallado : [];
        const index = [...history].map((x, i) => ({ x, i })).reverse().find(v => v.x && v.x.tipo === 'plan_autorizacion' && v.x.estado === 'pendiente');
        if (action === 'approve' || action === 'reject') {
            if (!index) throw new Error('No hay una solicitud de autorización pendiente');
            const item = history[index.i];
            if (action === 'approve') {
                const level = Number(item.nivelSolicitado || req.body.level || 0);
                if (!Number.isInteger(level) || level < 1 || level > 100) throw new Error('Nivel de autorización inválido');
                const catalog = await apexReadCatalog();
                const base = (catalog.base || []).filter(x => x.visible !== false && !x.agotado).slice().sort((a,b) => Number(a.position || 0) - Number(b.position || 0));
                const target = base.find(x => String(x.name).toLowerCase() === String(item.plan || '').toLowerCase()) || base[level - 1];
                if (!target) throw new Error('El plan solicitado ya no está disponible');
                const currentIndex = base.findIndex(x => String(x.name).toLowerCase() === String(u.plan || '').toLowerCase());
                const currentPlan = currentIndex >= 0 ? base[currentIndex] : null;
                const targetIndex = base.findIndex(x => String(x.name).toLowerCase() === String(target.name).toLowerCase());
                if (targetIndex < 0 || targetIndex !== currentIndex + 1) throw new Error('La solicitud ya no corresponde al siguiente plan');
                const cost = Math.max(0, Number(target.amount || 0) - Number(currentPlan?.amount || 0));
                const balance = Number(u.balance || 0);
                if (balance < cost) throw new Error('El usuario ya no tiene saldo suficiente para este plan');
                item.estado = 'aprobado'; item.fechaRespuesta = new Date().toISOString(); item.montoDescontado = cost;
                history[index.i] = item;
                history.push({ tipo: 'compra_plan', monto: -cost, concepto: 'Compra aprobada: ' + target.name, plan: target.name, montoPlan: Number(target.amount || 0), diferencia: cost, fecha: new Date().toISOString(), estado: 'aprobado' });
                const result = await client.query('UPDATE users SET balance = $1, plan = $2, plan_amount = $3, daily_earnings = $4, nivel_autorizado = 0, historial_detallado = $5::jsonb WHERE id = $6 RETURNING *', [balance - cost, target.name, Number(target.amount || 0), Number(target.daily || 0), JSON.stringify(history), u.id]);
                await apexGrantPlatformAccess(client, u.id, 365);
                await client.query('COMMIT');
                // La respuesta administrativa no debe esperar una notificación auxiliar.
                // El saldo, plan e historial ya quedaron confirmados con COMMIT.
                Promise.resolve().then(() => crearNotificacion({ userId: u.id, tipo: 'plan', titulo: 'Plan aprobado y activado', descripcion: `Tu plan ${target.name} fue aprobado y activado. Se descontaron ${cost.toFixed(2)} USDT.`, accion: 'informativa', entidadId: `plan-aprobado:${u.id}:${Date.now()}`, metadata: { plan: target.name, cost } })).catch(() => {});
                return res.json({ message: 'Solicitud aprobada, plan activado y saldo descontado', user: result.rows[0], request: item, plan: target, cost });
            }
            item.estado = 'rechazado'; item.fechaRespuesta = new Date().toISOString();
            history[index.i] = item;
            const rejected = await client.query('UPDATE users SET historial_detallado = $1::jsonb WHERE id = $2 RETURNING *', [JSON.stringify(history), u.id]);
            await client.query('COMMIT');
            return res.json({ message: 'Solicitud rechazada', user: rejected.rows[0], request: item });
        }
        const level = Number(req.body.level || 0);
        if (!Number.isInteger(level) || level < 0 || level > 100) throw new Error('Nivel de autorización inválido');
        const result = await client.query('UPDATE users SET nivel_autorizado = $1 WHERE id = $2 RETURNING *', [level, u.id]);
        await client.query('COMMIT');
        res.json({ message: 'Autorización actualizada', user: result.rows[0] });
    } catch (error) { try { await client.query('ROLLBACK'); } catch (_) {} res.status(400).json({ error: error.message || 'No se pudo procesar la autorización' }); }
    finally { client.release(); }
});


app.post('/api/user/task/submit', authenticate, async (req,res)=>{
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const q = await client.query('SELECT * FROM users WHERE id=$1 FOR UPDATE', [req.userId]);
        if (!q.rows.length) throw new Error('Usuario no encontrado');
        const taskIndex = Number(req.body && req.body.index);
        const note = String((req.body && (req.body.comprobante ?? req.body.nota)) || '').trim();
        if (!Number.isInteger(taskIndex) || taskIndex < 0) throw new Error('Tarea inválida');
        if (!note) throw new Error('Debes escribir el comprobante o la nota de la actividad');
        const user = q.rows[0];
        const tasks = Array.isArray(user.tareas_asignadas) ? user.tareas_asignadas : [];
        const task = tasks[taskIndex];
        if (!task) throw new Error('Tarea no encontrada');
        const state = String(task.estado || '').toLowerCase();
        if (['aprobada','aprobado','rechazada','rechazado','completada','completado','caducada','caducado'].includes(state) || task.completada === true) {
            throw new Error(['caducada','caducado'].includes(state) ? 'Esta tarea está caducada' : 'Esta tarea ya fue enviada o procesada');
        }
        const assignedAt = task.fechaAsignacion ? new Date(task.fechaAsignacion) : new Date(0);
        const explicitExpiry = task.fechaVencimiento ? new Date(task.fechaVencimiento) : null;
        const durationDays = Math.max(1, Number(task.diasVencimiento || task.dias_vencimiento || task.dias || 3));
        const expiry = explicitExpiry && !Number.isNaN(explicitExpiry.getTime()) ? explicitExpiry : new Date(assignedAt.getTime() + durationDays * 86400000);
        if (Date.now() >= expiry.getTime()) {
            task.estado = 'caducada'; task.status = 'caducada'; task.fechaCaducidad = new Date().toISOString();
            await client.query('UPDATE users SET tareas_asignadas=$1::jsonb WHERE id=$2', [JSON.stringify(tasks), req.userId]);
            await client.query('COMMIT');
            throw new Error('Esta tarea está caducada');
        }
        task.estado = 'completada';
        task.completada = true;
        task.nota = note;
        task.comprobante = note;
        task.fechaCompletado = new Date().toISOString();
        const updated = await client.query('UPDATE users SET tareas_asignadas=$1::jsonb WHERE id=$2 RETURNING *', [JSON.stringify(tasks), req.userId]);
        await client.query('COMMIT');
        res.json({message:'Comprobante enviado y pendiente de aprobación', user: publicUserData(updated.rows[0])});
    } catch (e) {
        try { await client.query('ROLLBACK'); } catch (_) {}
        res.status(400).json({error:e.message});
    } finally { client.release(); }
});
app.post('/api/admin/user/:id/task/assign', authenticate, isAdmin, async (req,res)=>{
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const key = String(req.params.id || '').trim();
        const q = await client.query('SELECT * FROM users WHERE id::text=$1 OR telefono=$1 LIMIT 1 FOR UPDATE', [key]);
        if (!q.rows.length) throw new Error('Usuario no encontrado');
        const u = q.rows[0];
        const t = req.body && req.body.tarea ? req.body.tarea : req.body;
        if (!t || !t.tareaId || !t.tareaNombre) throw new Error('Tarea inválida');
        const ts = Array.isArray(u.tareas_asignadas) ? u.tareas_asignadas : [];
        if (ts.some(x => String(x.tareaId) === String(t.tareaId) && (x.estado === 'pendiente' || x.estado === 'completada'))) {
            throw new Error('La tarea ya está asignada a este usuario');
        }
        const tarea = {
            tareaId: String(t.tareaId), tareaNombre: String(t.tareaNombre),
            tareaDescripcion: String(t.tareaDescripcion || t.descripcion || ''),
            tipo_recompensa: String(t.tipo_recompensa || 'puntos'), cantidad: Number(t.cantidad || 0),
            puntos: String(t.tipo_recompensa || 'puntos') === 'puntos' ? Number(t.cantidad || 0) : 0,
            estado: 'pendiente', fechaAsignacion: new Date().toISOString(),
            diasVencimiento: (Number(t.diasVencimiento || t.dias_vencimiento || t.dias || 0) > 0) ? Number(t.diasVencimiento || t.dias_vencimiento || t.dias) : ((t.fechaVencimiento && t.fechaAsignacion) ? Math.max(1, Math.round((new Date(t.fechaVencimiento).getTime() - new Date(t.fechaAsignacion).getTime()) / 86400000)) : 3),
            fechaVencimiento: t.fechaVencimiento || new Date(Date.now() + Math.max(1, Number(t.diasVencimiento || t.dias_vencimiento || t.dias || 3)) * 86400000).toISOString(), comprobante: null, fechaCompletado: null
        };
        ts.push(tarea);
        const r = await client.query('UPDATE users SET tareas_asignadas=$1::jsonb WHERE id=$2 RETURNING *', [JSON.stringify(ts), u.id]);
        await client.query('COMMIT');
        try {
            await crearNotificacion({
                userId: u.id,
                tipo: 'tarea',
                titulo: 'Nueva actividad asignada',
                descripcion: `El administrador te asignó la actividad: ${tarea.tareaNombre}`,
                accion: 'informativa',
                entidadId: `tarea-asignada:${u.id}:${tarea.tareaId}:${Date.now()}`,
                metadata: { tareaId: tarea.tareaId, tareaNombre: tarea.tareaNombre, tipoRecompensa: tarea.tipo_recompensa, cantidad: tarea.cantidad }
            });
        } catch (notificationError) { console.error('No se pudo notificar la asignación de tarea:', notificationError.message); }
        res.json({message:'Tarea asignada y notificada al usuario', user:r.rows[0], tarea, notificacionEnviada:true});
    } catch (e) { try { await client.query('ROLLBACK'); } catch (_) {} console.error('Error asignando tarea:', e); res.status(400).json({error:e.message}); }
    finally { client.release(); }
});
app.post('/api/admin/user/:id/task/approve', authenticate, isAdmin, async (req, res) => {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const q = await client.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [req.params.id]);
        if (!q.rows.length) throw new Error('Usuario no encontrado');
        const u = q.rows[0];
        const tareas = Array.isArray(u.tareas_asignadas) ? u.tareas_asignadas : [];
        const requestedId = req.body && (req.body.taskId || req.body.tareaId || req.body.id);
        let index = Number.isInteger(Number(req.body && req.body.index)) ? Number(req.body.index) : -1;
        if (requestedId != null && requestedId !== '') {
            const found = tareas.findIndex(t => String(t && (t.id || t.tareaId || t.taskId)) === String(requestedId));
            if (found >= 0) index = found;
        }
        const tarea = tareas[index];
        if (!tarea) throw new Error('Tarea no encontrada');
        const estado = String(tarea.estado || tarea.status || '').trim().toLowerCase();
        if (['aprobada', 'aprobado'].includes(estado)) throw new Error('Tarea ya aprobada');
        if (!['completada', 'completado', 'pendiente', 'enviada', ''].includes(estado)) throw new Error('La tarea no está pendiente de aprobación');

        const rewardType = String(tarea.tipo_recompensa || tarea.tipoRecompensa || tarea.recompensa_tipo || tarea.tipo || 'puntos').trim().toLowerCase();
        const quantity = Number(tarea.cantidad ?? tarea.monto ?? tarea.montoUSDT ?? tarea.recompensa ?? tarea.puntos ?? 0);
        if (!Number.isFinite(quantity) || quantity < 0) throw new Error('Recompensa inválida');
        const isMoney = ['usdt', 'usdt0', 'usd', 'dinero', 'saldo', 'monto', 'money'].includes(rewardType) || rewardType.includes('usdt');
        const points = isMoney ? 0 : Math.floor(quantity);
        const moneyBruto = isMoney ? Number(quantity.toFixed(2)) : 0;
        const liquidacion = isMoney ? liquidarRecompensaUSDT(moneyBruto) : {montoBruto:0,comision:0,montoNeto:0};
        const money = isMoney ? liquidacion.montoNeto : 0;
        const now = new Date().toISOString();
        tarea.estado = 'aprobada'; tarea.status = 'aprobado'; tarea.fechaAprobacion = now;
        if (req.body.nota !== undefined) tarea.notaAdmin = String(req.body.nota);

        const historial = Array.isArray(u.historial_detallado) ? u.historial_detallado : [];
        historial.push({ tipo: 'tarea', type: 'tarea', concepto: isMoney ? ('Tarea aprobada: ' + (tarea.tareaNombre || tarea.nombre || 'Actividad') + ' · ' + moneyBruto.toFixed(2) + ' - 23% = ' + money.toFixed(2) + ' USDT') : ('Tarea aprobada: ' + (tarea.tareaNombre || tarea.nombre || 'Actividad')), actividad: tarea.tareaNombre || tarea.nombre || 'Actividad', puntos: points, monto: money, montoBruto: moneyBruto, comision: liquidacion.comision, porcentajeComision: isMoney ? APEX_REWARD_COMMISSION_PERCENT : 0, amount: money, nota: tarea.notaAdmin || null, fecha: now, estado: 'aprobado', status: 'aprobado' });
        const weekStart = inicioSemanaLima(new Date());
        const oldWeekStart = normalizarFechaLima(u.ganado_semanal_inicio);
        const oldWeekly = oldWeekStart === weekStart ? Number(u.ganado_semanal || 0) : 0;
        const updated = await client.query(`UPDATE users SET tareas_asignadas=$1::jsonb, puntos=COALESCE(puntos,0)+$2, balance=COALESCE(balance,0)+$3, total_ganado=COALESCE(total_ganado,0)+$3, ganado_semanal=$4, ganado_semanal_inicio=$5::date, historial_detallado=$6::jsonb WHERE id=$7 RETURNING *`, [JSON.stringify(tareas), points, money, Number((oldWeekly + money).toFixed(2)), weekStart, JSON.stringify(historial), req.params.id]);
        await client.query('COMMIT');
        const saved = await pool.query('SELECT * FROM users WHERE id=$1', [req.params.id]);
        res.json({ message: 'Tarea aprobada', user: publicUserData(saved.rows[0]) });
    } catch (error) {
        try { await client.query('ROLLBACK'); } catch (_) {}
        res.status(400).json({ error: error.message || 'No se pudo aprobar la tarea' });
    } finally { client.release(); }
});

// ============================================================
// LOGROS MANUALES: ASIGNAR, INFORMAR, VERIFICAR Y RECLAMAR
// ============================================================
app.post('/api/admin/user/:id/achievement/assign', authenticate, isAdmin, async (req,res)=>{
    const client=await pool.connect();
    try{await client.query('BEGIN');const key=String(req.params.id||'').trim();const q=await client.query('SELECT * FROM users WHERE id::text=$1 OR telefono=$1 LIMIT 1 FOR UPDATE',[key]);if(!q.rows.length)throw new Error('Usuario no encontrado');const u=q.rows[0],a=req.body.logro||req.body;if(!a||!a.id)throw new Error('Logro inválido');const list=Array.isArray(u.logros_asignados)?u.logros_asignados:[];if(list.some(x=>String(x.logroId||x.id)===String(a.id)&&!['rechazado','reclamado'].includes(String(x.estado||''))))throw new Error('Este logro ya está asignado');const item={id:String(a.id),logroId:String(a.id),nombre:String(a.nombre||'Logro'),descripcion:String(a.descripcion||''),tipo:String(a.tipo||'referidos'),meta:String(a.tipo||'')==='plan'?null:Math.max(1,Number(a.meta)||1),recompensa_tipo:String(a.recompensa_tipo||a.tipo_recompensa||'puntos'),recompensa:Math.max(0,Number(a.recompensa||a.cantidad)||0),dias_vigencia:Math.max(1,Number(a.dias_vigencia||a.dias)||30),estado:'asignado',fechaAsignacion:new Date().toISOString()};list.push(item);const r=await client.query('UPDATE users SET logros_asignados=$1::jsonb WHERE id=$2 RETURNING *',[JSON.stringify(list),u.id]);await client.query('COMMIT');res.json({message:'Logro asignado',user:publicUserData(r.rows[0]),logro:item});}catch(e){try{await client.query('ROLLBACK')}catch(_){}res.status(400).json({error:e.message})}finally{client.release()}
});
app.post('/api/user/achievement/report', authenticate, async (req,res)=>{
    const client=await pool.connect();
    try{await client.query('BEGIN');const q=await client.query('SELECT * FROM users WHERE id=$1 FOR UPDATE',[req.userId]);if(!q.rows.length)throw new Error('Usuario no encontrado');const u=q.rows[0],list=Array.isArray(u.logros_asignados)?u.logros_asignados:[],id=String(req.body.logroId||req.body.id||''),idx=list.findIndex(x=>String(x.logroId||x.id)===id);if(idx<0)throw new Error('Logro no encontrado');const l=list[idx],state=String(l.estado||'asignado');if(!['asignado','rechazado'].includes(state))throw new Error('Este logro ya fue informado o procesado');l.estado='informado';l.notaUsuario=String(req.body.nota||'').trim();l.fechaInformado=new Date().toISOString();list[idx]=l;const r=await client.query('UPDATE users SET logros_asignados=$1::jsonb WHERE id=$2 RETURNING *',[JSON.stringify(list),u.id]);await client.query('COMMIT');res.json({message:'Logro informado y pendiente de verificación',user:publicUserData(r.rows[0])});}catch(e){try{await client.query('ROLLBACK')}catch(_){}res.status(400).json({error:e.message})}finally{client.release()}
});
app.post('/api/admin/user/:id/achievement/review', authenticate, isAdmin, async (req,res)=>{
    const client=await pool.connect();
    try{await client.query('BEGIN');const q=await client.query('SELECT * FROM users WHERE id::text=$1 OR telefono=$1 LIMIT 1 FOR UPDATE',[String(req.params.id)]);if(!q.rows.length)throw new Error('Usuario no encontrado');const u=q.rows[0],list=Array.isArray(u.logros_asignados)?u.logros_asignados:[],id=String(req.body.logroId||req.body.id||''),idx=list.findIndex(x=>String(x.logroId||x.id)===id);if(idx<0)throw new Error('Logro no encontrado');const l=list[idx];if(String(l.estado)!=='informado')throw new Error('El logro no está pendiente de verificación');const approved=req.body.aprobado===true;l.estado=approved?'verificado':'rechazado';l.notaAdmin=String(req.body.nota||'');l.fechaRevision=new Date().toISOString();list[idx]=l;const r=await client.query('UPDATE users SET logros_asignados=$1::jsonb WHERE id=$2 RETURNING *',[JSON.stringify(list),u.id]);await client.query('COMMIT');res.json({message:approved?'Logro verificado; el usuario ya puede reclamar':'Logro rechazado',user:publicUserData(r.rows[0])});}catch(e){try{await client.query('ROLLBACK')}catch(_){}res.status(400).json({error:e.message})}finally{client.release()}
});
app.post('/api/user/achievement/claim', authenticate, async (req,res)=>{
    const client=await pool.connect();
    try{await client.query('BEGIN');const q=await client.query('SELECT * FROM users WHERE id=$1 FOR UPDATE',[req.userId]);if(!q.rows.length)throw new Error('Usuario no encontrado');const u=q.rows[0],list=Array.isArray(u.logros_asignados)?u.logros_asignados:[],id=String(req.body.logroId||req.body.id||''),idx=list.findIndex(x=>String(x.logroId||x.id)===id);if(idx<0)throw new Error('Logro no encontrado');const l=list[idx];if(String(l.estado)!=='verificado')throw new Error('El logro todavía no ha sido verificado por el administrador');const type=String(l.recompensa_tipo||l.tipo_recompensa||'puntos').toLowerCase(),qty=Math.max(0,Number(l.recompensa||l.cantidad)||0),liquidacion=type.includes('usdt')?liquidarRecompensaUSDT(qty):{montoBruto:0,comision:0,montoNeto:0},money=type.includes('usdt')?liquidacion.montoNeto:0,points=type.includes('usdt')?0:Math.floor(qty),now=new Date().toISOString(),hist=Array.isArray(u.historial_detallado)?u.historial_detallado:[];l.estado='reclamado';l.fechaReclamado=now;list[idx]=l;hist.push({tipo:'logro',concepto:type.includes('usdt')?'Logro reclamado: '+l.nombre+' · '+qty.toFixed(2)+' - 23% = '+money.toFixed(2)+' USDT':'Logro reclamado: '+l.nombre,monto:money,montoBruto:liquidacion.montoBruto,comision:liquidacion.comision,porcentajeComision:type.includes('usdt')?APEX_REWARD_COMMISSION_PERCENT:0,puntos:points,fecha:now,estado:'aprobado'});const weekStart=inicioSemanaLima(new Date()),oldStart=normalizarFechaLima(u.ganado_semanal_inicio),weekly=oldStart===weekStart?Number(u.ganado_semanal||0):0;const r=await client.query(`UPDATE users SET logros_asignados=$1::jsonb,balance=COALESCE(balance,0)+$2,puntos=COALESCE(puntos,0)+$3,total_ganado=COALESCE(total_ganado,0)+$2,ganado_semanal=$4,ganado_semanal_inicio=$5::date,historial_detallado=$6::jsonb WHERE id=$7 RETURNING *`,[JSON.stringify(list),money,points,Number((weekly+money).toFixed(2)),weekStart,JSON.stringify(hist),u.id]);await client.query('COMMIT');res.json({message:'Recompensa acreditada',user:publicUserData(r.rows[0]),recompensa:{tipo:type,cantidad:qty,montoNeto:money,comision:liquidacion.comision,porcentajeComision:type.includes('usdt')?APEX_REWARD_COMMISSION_PERCENT:0}});}catch(e){try{await client.query('ROLLBACK')}catch(_){}res.status(400).json({error:e.message})}finally{client.release()}
});

app.delete('/api/admin/user/:id/assignments', authenticate, isAdmin, async (req,res)=>{
    const type=String(req.body?.tipo||req.body?.type||'').toLowerCase();
    const rawId=req.body?.id ?? req.body?.index;
    const allowed={tarea:'tareas_asignadas',logro:'logros_asignados',cupon:'cupones_asignados'};
    const field=allowed[type];
    if(!field) return res.status(400).json({error:'Tipo de asignación inválido'});
    const client=await pool.connect();
    try{await client.query('BEGIN');const q=await client.query('SELECT * FROM users WHERE id=$1 FOR UPDATE',[req.params.id]);if(!q.rows.length)throw new Error('Usuario no encontrado');const u=q.rows[0];const list=Array.isArray(u[field])?u[field]:[];let idx=-1;if(type==='tarea'&&Number.isInteger(Number(rawId)))idx=Number(rawId);else idx=list.findIndex(x=>String(x?.id??x?.logroId??x?.cuponId??x?.codigo??x)===String(rawId));if(idx<0||idx>=list.length)throw new Error('Asignación no encontrada');const removed=list.splice(idx,1)[0];const r=await client.query(`UPDATE users SET ${field}=$1::jsonb WHERE id=$2 RETURNING *`,[JSON.stringify(list),u.id]);await client.query('COMMIT');res.json({message:'Asignación eliminada',tipo:type,removed,user:publicUserData(r.rows[0])});}catch(e){try{await client.query('ROLLBACK')}catch(_){}res.status(400).json({error:e.message});}finally{client.release();}
});
app.post('/api/admin/user/:id/task/reject', authenticate, isAdmin, async (req,res)=>{try{const q=await pool.query('SELECT tareas_asignadas FROM users WHERE id=$1',[req.params.id]);if(!q.rows.length)return res.status(404).json({error:'Usuario no encontrado'});const ts=q.rows[0].tareas_asignadas||[],t=ts[Number(req.body.index)];if(!t)return res.status(404).json({error:'Tarea no encontrada'});t.estado='rechazada';t.fechaRechazo=new Date().toISOString();t.notaAdmin=String(req.body.nota||'');const r=await pool.query('UPDATE users SET tareas_asignadas=$1 WHERE id=$2 RETURNING *',[JSON.stringify(ts),req.params.id]);res.json({message:'Tarea rechazada',user:publicUserData(r.rows[0])});}catch(e){res.status(500).json({error:'Error procesando tarea'})}});
app.post('/api/admin/user/:id/withdraw/approve', authenticate, isAdmin, async (req,res)=>{const client=await pool.connect();try{await client.query('BEGIN');const q=await client.query('SELECT * FROM users WHERE id=$1 FOR UPDATE',[req.params.id]);if(!q.rows.length)throw new Error('Usuario no encontrado');const u=q.rows[0],h=Array.isArray(u.historial)?u.historial:[];const requestedDate=String(req.body.fecha||'');let i=Number(req.body.index);if(requestedDate){const found=h.findIndex(function(item){return item&&item.type==='retiro'&&item.status==='pendiente'&&String(item.date)===requestedDate});if(found>=0)i=found}const w=h[i];if(!w||w.type!=='retiro'||w.status!=='pendiente')throw new Error('Retiro pendiente no encontrado');w.status='aprobado';w.approvedAt=new Date().toISOString();w.nota_admin=String(req.body.nota||'');w.direccion_envio=w.address||u.direccion_retiro||null;const d=Array.isArray(u.historial_detallado)?u.historial_detallado:[];d.push({tipo:'retiro',concepto:'Retiro aprobado'+(w.nota_admin?'. Nota: '+w.nota_admin:''),monto:Number(w.amount||0),comision:Number(w.commission||0),neto:Number(w.netAmount||w.amount||0),fecha:new Date().toISOString(),estado:'aprobado'});const r=await client.query('UPDATE users SET historial=$1,historial_detallado=$2 WHERE id=$3 RETURNING *',[JSON.stringify(h),JSON.stringify(d),req.params.id]);await client.query('COMMIT');res.json({message:'Retiro aprobado',user:publicUserData(r.rows[0])})}catch(e){try{await client.query('ROLLBACK')}catch{}res.status(400).json({error:e.message})}finally{client.release()}});
app.post('/api/admin/user/:id/withdraw/reject', authenticate, isAdmin, async (req,res)=>{const client=await pool.connect();try{await client.query('BEGIN');const q=await client.query('SELECT * FROM users WHERE id=$1 FOR UPDATE',[req.params.id]);if(!q.rows.length)throw new Error('Usuario no encontrado');const u=q.rows[0],h=Array.isArray(u.historial)?u.historial:[];const requestedDate=String(req.body.fecha||'');let i=Number(req.body.index);if(requestedDate){const found=h.findIndex(function(item){return item&&item.type==='retiro'&&item.status==='pendiente'&&String(item.date)===requestedDate});if(found>=0)i=found}const w=h[i];if(!w||w.type!=='retiro'||w.status!=='pendiente')throw new Error('Retiro pendiente no encontrado');w.status='rechazado';w.rejectedAt=new Date().toISOString();const amount=Number(w.amount||0);const d=Array.isArray(u.historial_detallado)?u.historial_detallado:[];d.push({tipo:'retiro_reembolso',concepto:'Saldo devuelto por retiro rechazado',monto:amount,fecha:new Date().toISOString(),estado:'aprobado'});const r=await client.query('UPDATE users SET balance=COALESCE(balance,0)+$1,historial=$2,historial_detallado=$3 WHERE id=$4 RETURNING *',[amount,JSON.stringify(h),JSON.stringify(d),req.params.id]);await client.query('COMMIT');res.json({message:'Retiro rechazado y saldo devuelto',user:publicUserData(r.rows[0])})}catch(e){try{await client.query('ROLLBACK')}catch{}res.status(400).json({error:e.message})}finally{client.release()}});
// ============================================================

// APEX_LOGIN_NOTICE_V1 - aviso visual configurable al iniciar sesión
async function ensureLoginNoticeSchema(){
    await pool.query(`CREATE TABLE IF NOT EXISTS configuracion (id SERIAL PRIMARY KEY, updated_at TIMESTAMP DEFAULT NOW())`);
    await pool.query("ALTER TABLE configuracion ADD COLUMN IF NOT EXISTS apex_login_notice JSONB DEFAULT '{}'::jsonb");
}
function normalizeLoginNotice(value){
    const x=value&&typeof value==='object'?value:{};
    const image=String(x.image||x.imageUrl||x.imageData||'').trim();
    const start=String(x.startDate||'').slice(0,10), end=String(x.endDate||'').slice(0,10);
    return {id:String(x.id||'').trim().slice(0,80),title:String(x.title||'').trim().slice(0,120),image,startDate:start,endDate:end,enabled:x.enabled!==false};
}
function loginNoticeIsActive(n,today=apexDate(new Date())){return !!(n&&n.enabled&&n.image&&n.startDate&&n.endDate&&today>=n.startDate&&today<=n.endDate)}
app.get('/api/user/login-notice',authenticate,async(req,res)=>{try{await ensureLoginNoticeSchema();const q=await pool.query('SELECT apex_login_notice FROM configuracion WHERE id=1'),n=normalizeLoginNotice(q.rows[0]?.apex_login_notice);res.json({notice:loginNoticeIsActive(n)?n:null})}catch(e){console.error('login notice read',e);res.status(500).json({error:'No se pudo cargar el aviso'})}});
app.get('/api/admin/login-notice',authenticate,isAdmin,async(req,res)=>{try{await ensureLoginNoticeSchema();const q=await pool.query('SELECT apex_login_notice FROM configuracion WHERE id=1');res.json({notice:normalizeLoginNotice(q.rows[0]?.apex_login_notice)})}catch(e){res.status(500).json({error:'No se pudo cargar la configuración del aviso'})}});
app.put('/api/admin/login-notice',authenticate,isAdmin,async(req,res)=>{try{await ensureLoginNoticeSchema();const n=normalizeLoginNotice(req.body||{});if(n.image.length>6291456)throw Error('La imagen enviada es demasiado grande; usa una imagen de hasta 4 MB');if(!n.startDate||!n.endDate)throw Error('Indica la fecha de inicio y finalización');if(n.endDate<n.startDate)throw Error('La fecha final no puede ser anterior a la inicial');if(!/^https?:\/\//i.test(n.image)&&!/^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(n.image))throw Error('La imagen debe ser una URL HTTPS o un archivo de imagen válido');n.id=n.id||'notice-'+Date.now();const r=await pool.query(`INSERT INTO configuracion(id,apex_login_notice,updated_at) VALUES(1,$1::jsonb,NOW()) ON CONFLICT(id) DO UPDATE SET apex_login_notice=$1::jsonb,updated_at=NOW() RETURNING apex_login_notice`,[JSON.stringify(n)]);res.json({message:'Aviso guardado',notice:normalizeLoginNotice(r.rows[0].apex_login_notice)})}catch(e){res.status(400).json({error:e.message||'No se pudo guardar el aviso'})}});
app.delete('/api/admin/login-notice',authenticate,isAdmin,async(req,res)=>{try{await ensureLoginNoticeSchema();await pool.query("INSERT INTO configuracion(id,apex_login_notice,updated_at) VALUES(1,'{}'::jsonb,NOW()) ON CONFLICT(id) DO UPDATE SET apex_login_notice='{}'::jsonb,updated_at=NOW()");res.json({message:'Aviso eliminado'})}catch(e){res.status(400).json({error:'No se pudo eliminar el aviso'})}});

// APEX_PLANES_ESPECIALES_V3 - planes con ventana fija y check-in diario
async function ensureApexPlansV2(){await pool.query(`CREATE TABLE IF NOT EXISTS configuracion (id SERIAL PRIMARY KEY, updated_at TIMESTAMP DEFAULT NOW())`);await pool.query("ALTER TABLE configuracion ADD COLUMN IF NOT EXISTS apex_plans_catalog JSONB DEFAULT '[]'::jsonb, ADD COLUMN IF NOT EXISTS apex_special_plans JSONB DEFAULT '[]'::jsonb, ADD COLUMN IF NOT EXISTS apex_plus_plans JSONB DEFAULT '[]'::jsonb");await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS apex_special_states JSONB DEFAULT '[]'::jsonb, ADD COLUMN IF NOT EXISTS apex_plus_states JSONB DEFAULT '[]'::jsonb, ADD COLUMN IF NOT EXISTS platform_access_started_at DATE, ADD COLUMN IF NOT EXISTS platform_access_until DATE");}
const APEX_BASE_PLANS_DEFAULT=[{id:'temporal',name:'Temporal',amount:200,daily:5,visible:true,agotado:false},{id:'trader',name:'Trader',amount:300,daily:8,visible:true,agotado:false},{id:'analista',name:'Analista',amount:500,daily:13,visible:true,agotado:false},{id:'gestor',name:'Gestor',amount:800,daily:17,visible:true,agotado:false},{id:'master',name:'Master',amount:1200,daily:27,visible:true,agotado:false},{id:'elite',name:'Elite',amount:1800,daily:42,visible:true,agotado:false}];
function apexPlanId(v){return String(v||'').toLowerCase().trim().replace(/[^a-z0-9_-]+/g,'-').replace(/^-|-$/g,'').slice(0,50)}
function apexNormalizeBase(list){const src=Array.isArray(list)?list:APEX_BASE_PLANS_DEFAULT;return src.map((x,n)=>{const d=APEX_BASE_PLANS_DEFAULT[n]||{};const id=apexPlanId(x.id||x.name||('base-'+(n+1)))||('base-'+(n+1));return {id,name:String(x.name||d.name||'Plan').trim().slice(0,60)||'Plan',amount:Math.max(0,Number(x.amount??d.amount)||0),daily:Math.max(0,Number(x.daily??d.daily)||0),position:apexPlanPosition(x.position??x.posicion,n),visible:x.visible!==false,agotado:x.agotado===true}})}
function apexDate(v){return normalizarFechaLima(v)||''}
function apexNormalizePlanWindow(x){const start=apexDate(x.startDate||x.fechaInicio||x.fecha_inicio);return {startDate:start}}
function apexWeekdays(value){const a=Array.isArray(value)?value.map(Number).filter(Number.isInteger):[];const valid=a.filter(x=>x>=0&&x<=6);return valid.length?Array.from(new Set(valid)):[1,2,3,4,5]}
function apexPlanPosition(value,n){const p=Math.floor(Number(value));return Number.isInteger(p)&&p>0?p:n+1}
function apexNormalizeSpecial(list){return (Array.isArray(list)?list:[]).map((x,n)=>{const id=apexPlanId(x.id||x.nombre||('especial-'+(n+1)))||('especial-'+(n+1));return {id,nombre:String(x.nombre||'Plan Especial').trim().slice(0,60)||'Plan Especial',amount:Math.max(0,Number(x.amount??x.monto)||0),daily:Math.max(0,Number(x.daily??x.ganancia_diaria)||0),days:Math.max(1,Math.floor(Number(x.days??x.duracion_dias)||1)),startDate:apexDate(x.startDate||x.fechaInicio||x.fecha_inicio),weekdays:apexWeekdays(x.weekdays||x.diasActivos||x.dias_activos),position:apexPlanPosition(x.position??x.posicion,n),visible:x.visible!==false,agotado:x.agotado===true}})}
function apexNormalizePlus(list){return (Array.isArray(list)?list:[]).map((x,n)=>{const id=apexPlanId(x.id||x.nombre||('plus-'+(n+1)))||('plus-'+(n+1));return {id,nombre:String(x.nombre||'Plan Plus').trim().slice(0,60)||'Plan Plus',amount:Math.max(0,Number(x.amount??x.monto)||0),daily:Math.max(0,Number(x.daily??x.ganancia_diaria)||0),days:Math.max(1,Math.floor(Number(x.days??x.duracion_dias)||1)),claimEveryDays:Math.max(1,Math.floor(Number(x.claimEveryDays??x.frecuenciaCobro??x.frecuencia_cobro_dias)||1)),startDate:apexDate(x.startDate||x.fechaInicio||x.fecha_inicio),weekdays:apexWeekdays(x.weekdays||x.diasActivos||x.dias_activos),position:apexPlanPosition(x.position??x.posicion,n),visible:x.visible!==false,agotado:x.agotado===true}})}
// La estructura de planes se prepara al iniciar/configurar el módulo. Esta función
// solo lee el catálogo: no debe ejecutar ALTER TABLE mientras otra transacción
// mantiene bloqueada una fila de users durante una aprobación administrativa.
async function apexReadCatalog(db=pool){const q=await db.query('SELECT apex_plans_catalog,apex_special_plans,apex_plus_plans FROM configuracion WHERE id=1');const r=q.rows[0]||{};return {base:apexNormalizeBase(Array.isArray(r.apex_plans_catalog)?r.apex_plans_catalog:APEX_BASE_PLANS_DEFAULT),special:apexNormalizeSpecial(r.apex_special_plans),plus:apexNormalizePlus(r.apex_plus_plans)}}
function apexState(states,id){const a=Array.isArray(states)?states:[],x=a.find((z)=>String(z.planId)===String(id));return x||{planId:id,status:'none',checkins:0,earned:0,lastCheckin:null}}
function apexAddDays(date,days){const d=new Date(String(date)+'T00:00:00Z');d.setUTCDate(d.getUTCDate()+Number(days)-1);return d.toISOString().slice(0,10)}
function apexDiffDays(a,b){return Math.floor((new Date(String(b)+'T00:00:00Z')-new Date(String(a)+'T00:00:00Z'))/86400000)}
function apexCountOperatingDays(from,to,weekdays){if(!from||!to||to<from)return 0;const allowed=new Set(apexWeekdays(weekdays)),a=new Date(from+'T00:00:00Z'),b=new Date(to+'T00:00:00Z');let count=0;for(let d=new Date(a);d<=b;d.setUTCDate(d.getUTCDate()+1))if(allowed.has(d.getUTCDay()))count++;return count}
function apexAddOperatingDays(start,count,weekdays){const allowed=new Set(apexWeekdays(weekdays)),d=new Date(String(start)+'T00:00:00Z');let n=0;while(n<Math.max(1,Number(count)||1)){if(allowed.has(d.getUTCDay()))n++;if(n<Math.max(1,Number(count)||1))d.setUTCDate(d.getUTCDate()+1)}return d.toISOString().slice(0,10)}
function apexWindow(plan,state,today=apexDate(new Date())){const start=apexDate(state.startDate||plan.startDate)||today,totalDays=Math.max(1,Number(plan.days||1)+Number(state.extraDays||0)),end=apexDate(state.claimDeadline||'')||apexAddOperatingDays(start,totalDays,plan.weekdays),elapsed=today<start?0:apexCountOperatingDays(start,today>end?end:today,plan.weekdays),remaining=today<start?totalDays:(today>end?0:apexCountOperatingDays(today,end,plan.weekdays));return {startDate:start,endDate:end,calendarDays:totalDays,elapsedDays:elapsed,remainingDays:remaining,missedDays:Math.max(0,elapsed-Number(state.checkins||0))}}
function apexShiftDate(date,days){const d=new Date(String(date)+'T00:00:00Z');d.setUTCDate(d.getUTCDate()+Number(days||0));return d.toISOString().slice(0,10)}
function apexViewState(plan,state){const v=apexWindow(plan,state),today=apexDate(new Date()),interval=Math.max(1,Math.floor(Number(plan.claimEveryDays)||1)),last=apexDate(state.lastClaimAt||state.claimedAt),next=last?apexShiftDate(last,interval):(v.startDate?apexAddDays(v.startDate,interval):today),claimable=today>=next;return {...state,...v,checkins:Number(state.checkins||0),earned:Number(state.earned||0),status:String(state.status||'none'),claimEveryDays:interval,nextClaimDate:next,daysUntilClaim:claimable?0:Math.max(0,apexDiffDays(today,next)),claimable}}
function apexActivateState(st,p,now){const today=apexDate(now)||apexDate(new Date());return {...st,status:'active',startDate:apexDate(p.startDate)||today,checkins:0,earned:0,lastCheckin:null}}
function apexCheckinState(st,p){const today=apexDate(new Date()),v=apexWindow(p,st),weekday=new Date(today+'T00:00:00Z').getUTCDay();if(today<v.startDate)throw Error('Este plan todavía no comienza. Inicia el '+v.startDate);if(today>v.endDate){st.status=Number(st.earned||0)>0?'ready':'expired';throw Error('La fecha de cierre de este plan ya pasó');}if(!apexWeekdays(p.weekdays).includes(weekday))throw Error('El check-in no está disponible hoy. Este plan funciona '+apexWeekdays(p.weekdays).map(x=>['Dom','Lun','Mar','Mié','Jue','Vie','Sáb'][x]).join(', ')+'.');if(st.lastCheckin===today)throw Error('El check-in de hoy ya fue registrado');st.checkins=Number(st.checkins||0)+1;st.earned=Number((Number(st.earned||0)+Number(p.daily||0)).toFixed(2));st.lastCheckin=today;if(st.checkins>=Number(p.days||1)+Number(st.extraDays||0))st.status='ready';return st}
async function apexGrantPlatformAccess(client,userId,days=365){const d=Math.max(1,Math.floor(Number(days)||365)),today=apexDate(new Date()),q=await client.query('SELECT platform_access_until FROM users WHERE id=$1 FOR UPDATE',[userId]);if(!q.rows.length)return null;const current=apexDate(q.rows[0].platform_access_until);const base=current&&current>=today?current:today;const until=apexAddDays(base,d);return client.query('UPDATE users SET platform_access_started_at=COALESCE(platform_access_started_at,$1::date),platform_access_until=$2::date WHERE id=$3 RETURNING *',[today,until,userId])}
async function apexSaveState(client,userId,state,column='apex_special_states'){const q=await client.query(`SELECT ${column} FROM users WHERE id=$1 FOR UPDATE`,[userId]);const a=Array.isArray(q.rows[0]?.[column])?q.rows[0][column]:[],idx=a.findIndex((z)=>String(z.planId)===String(state.planId));if(idx>=0)a[idx]=state;else a.push(state);return client.query(`UPDATE users SET ${column}=$1::jsonb WHERE id=$2 RETURNING *`,[JSON.stringify(a),userId])}
app.get('/api/plans/catalog',authenticate,async(req,res)=>{try{res.json(await apexReadCatalog())}catch(e){res.status(500).json({error:'No se pudo cargar Planes'})}});
function apexSortAcquired(a,b){const ta=Date.parse(a.state?.requestedAt||a.state?.acquiredAt||a.state?.startDate||'')||Number.MAX_SAFE_INTEGER,tb=Date.parse(b.state?.requestedAt||b.state?.acquiredAt||b.state?.startDate||'')||Number.MAX_SAFE_INTEGER;return ta-tb||String(a.id).localeCompare(String(b.id))}
app.get('/api/user/special-plans',authenticate,async(req,res)=>{try{const c=await apexReadCatalog(),q=await pool.query('SELECT apex_special_states,produccion_pausada FROM users WHERE id=$1',[req.userId]);const plans=c.special.filter(x=>x.visible||apexState(q.rows[0]?.apex_special_states,x.id).status!=='none').map(x=>({...x,state:apexViewState(x,apexState(q.rows[0]?.apex_special_states,x.id))}));plans.sort(apexSortAcquired);res.json({plans,paused:q.rows[0]?.produccion_pausada===true})}catch(e){res.status(500).json({error:'No se pudieron cargar planes especiales'})}});
app.get('/api/user/plus-plans',authenticate,async(req,res)=>{try{const c=await apexReadCatalog(),q=await pool.query('SELECT apex_plus_states,produccion_pausada FROM users WHERE id=$1',[req.userId]);const plans=c.plus.filter(x=>x.visible||apexState(q.rows[0]?.apex_plus_states,x.id).status!=='none').map(x=>({...x,state:apexViewState(x,apexState(q.rows[0]?.apex_plus_states,x.id))}));plans.sort(apexSortAcquired);res.json({plans,paused:q.rows[0]?.produccion_pausada===true})}catch(e){res.status(500).json({error:'No se pudieron cargar Planes Plus'})}});
app.get('/api/admin/plans/catalog',authenticate,isAdmin,async(req,res)=>{try{res.json(await apexReadCatalog())}catch(e){res.status(500).json({error:'No se pudo cargar configuración de planes'})}});
app.put('/api/admin/plans/catalog',authenticate,isAdmin,async(req,res)=>{try{await ensureApexPlansV2();const current=await apexReadCatalog(),base=apexNormalizeBase(req.body.base===undefined?current.base:req.body.base),special=apexNormalizeSpecial(req.body.special===undefined?current.special:req.body.special),plus=apexNormalizePlus(req.body.plus===undefined?current.plus:req.body.plus);await pool.query("INSERT INTO configuracion(id,apex_plans_catalog,apex_special_plans,apex_plus_plans,updated_at) VALUES(1,$1::jsonb,$2::jsonb,$3::jsonb,NOW()) ON CONFLICT(id) DO UPDATE SET apex_plans_catalog=$1::jsonb,apex_special_plans=$2::jsonb,apex_plus_plans=$3::jsonb,updated_at=NOW()",[JSON.stringify(base),JSON.stringify(special),JSON.stringify(plus)]);res.json({message:'Planes guardados',base,special,plus})}catch(e){res.status(400).json({error:e.message||'No se pudieron guardar los planes'})}});
async function apexAuthorizations(req,res,column,kind){try{const c=await apexReadCatalog(),field=kind==='plus'?'apex_plus_states':'apex_special_states',q=await pool.query(`SELECT id,nombre,apellido,telefono,balance,plan,${field} FROM users ORDER BY id`),list=c[kind],rows=[];for(const u of q.rows)for(const x of list){const st=apexState(u[field],x.id);if(st.status!=='none'&&st.status!=='rejected')rows.push({userId:u.id,nombre:u.nombre,apellido:u.apellido,telefono:u.telefono,balance:Number(u.balance||0),plan:x.nombre,planId:x.id,state:apexViewState(x,st),checkins:Number(st.checkins||0),earned:Number(st.earned||0),days:Number(x.days||0),kind});}rows.sort((a,b)=>{const rank={pending_authorization:0,claim_requested:1,active:2,ready:3,expired:4,completed:5};return (rank[a.state.status]??9)-(rank[b.state.status]??9)||new Date(a.state.requestedAt||a.state.claimRequestedAt||0)-new Date(b.state.requestedAt||b.state.claimRequestedAt||0)});res.json({rows})}catch(e){res.status(500).json({error:'No se pudieron cargar solicitudes'})}}
app.get('/api/admin/special-plans/authorizations',authenticate,isAdmin,(req,res)=>apexAuthorizations(req,res,'special','special'));
app.get('/api/admin/plus-plans/authorizations',authenticate,isAdmin,(req,res)=>apexAuthorizations(req,res,'plus','plus'));
app.post('/api/admin/platform-access/grant',authenticate,isAdmin,async(req,res)=>{await ensureApexPlansV2();const c=await pool.connect();try{await c.query('BEGIN');const days=Math.max(1,Math.floor(Number(req.body.days)||365)),id=req.body.userId?Number(req.body.userId):null;if(id){const r=await apexGrantPlatformAccess(c,id,days);if(!r?.rows.length)throw Error('Usuario no encontrado');await c.query('COMMIT');return res.json({message:`${days} días asignados`,user:r.rows[0]})}const r=await c.query("SELECT id FROM users WHERE COALESCE(es_admin,false)=false AND plan IS NOT NULL AND LOWER(TRIM(plan)) NOT IN ('','sin plan','sin_plan')");for(const u of r.rows)await apexGrantPlatformAccess(c,u.id,days);await c.query('COMMIT');res.json({message:`${days} días asignados a ${r.rows.length} usuarios con plan`,count:r.rows.length})}catch(e){try{await c.query('ROLLBACK')}catch(_){}res.status(400).json({error:e.message})}finally{c.release()}});
app.post('/api/admin/platform-access/adjust',authenticate,isAdmin,async(req,res)=>{const c=await pool.connect();try{await ensureApexPlansV2();await c.query('BEGIN');const id=Number(req.body.userId),days=Math.floor(Number(req.body.days)||0),mode=String(req.body.mode||'add');if(!id||!days)throw Error('Indica una cantidad de días válida');const q=await c.query('SELECT platform_access_until FROM users WHERE id=$1 FOR UPDATE',[id]);if(!q.rows.length)throw Error('Usuario no encontrado');const today=apexDate(new Date()),current=apexDate(q.rows[0].platform_access_until),base=current&&current>=today?current:today;let until;if(mode==='set')until=apexAddDays(today,days);else if(mode==='remove'){const source=current&&current>=today?current:today;const left=Math.max(0,apexDiffDays(today,source)+1-days);until=left?apexAddDays(today,left):null}else until=apexAddDays(base,days);const r=until?await c.query('UPDATE users SET platform_access_started_at=COALESCE(platform_access_started_at,$1::date),platform_access_until=$2::date WHERE id=$3 RETURNING *',[today,until,id]):await c.query('UPDATE users SET platform_access_until=NULL WHERE id=$1 RETURNING *',[id]);await c.query('COMMIT');res.json({message:mode==='remove'?`${days} días eliminados`:mode==='set'?`Acceso establecido en ${days} días`:`${days} días agregados`,user:r.rows[0]})}catch(e){try{await c.query('ROLLBACK')}catch(_){}res.status(400).json({error:e.message})}finally{c.release()}});
app.post('/api/admin/user/:id/special-plans/:planId/authorize',authenticate,isAdmin,async(req,res)=>{const c=await pool.connect();try{await c.query('BEGIN');const cat=await apexReadCatalog(c),p=cat.special.find(x=>x.id===req.params.planId),q=await c.query('SELECT * FROM users WHERE id=$1 FOR UPDATE',[req.params.id]);if(!p||!q.rows.length)throw Error('Plan especial o usuario no encontrado');const u=q.rows[0],st=apexState(u.apex_special_states,p.id);if(st.status!=='pending_authorization')throw Error('No hay una compra pendiente');if(Number(u.balance||0)<p.amount)throw Error('El usuario ya no tiene saldo suficiente');const now=new Date(),next=apexActivateState(st,p,now),hist=Array.isArray(u.historial_detallado)?u.historial_detallado:[];hist.push({tipo:'plan_especial_autorizado',concepto:'Compra autorizada: '+p.nombre,monto:Number(p.amount||0),fecha:now.toISOString(),estado:'autorizado'});await apexSaveState(c,req.params.id,next);await c.query('UPDATE users SET balance=COALESCE(balance,0)-$1,historial_detallado=$2::jsonb WHERE id=$3',[p.amount,JSON.stringify(hist),req.params.id]);await apexGrantPlatformAccess(c,req.params.id,365);await c.query('COMMIT');res.json({message:'Compra aprobada y plan activado',state:apexViewState(p,next)})}catch(e){try{await c.query('ROLLBACK')}catch(_){}res.status(400).json({error:e.message})}finally{c.release()}});
app.post('/api/admin/user/:id/special-plans/:planId/reject-purchase',authenticate,isAdmin,async(req,res)=>{const c=await pool.connect();try{await c.query('BEGIN');const cat=await apexReadCatalog(c),p=cat.special.find(x=>x.id===req.params.planId),q=await c.query('SELECT * FROM users WHERE id=$1 FOR UPDATE',[req.params.id]);if(!p||!q.rows.length)throw Error('Plan especial o usuario no encontrado');const st=apexState(q.rows[0].apex_special_states,p.id);if(st.status!=='pending_authorization')throw Error('No hay una compra pendiente');const next={...st,status:'none',rejectedAt:new Date().toISOString()};await apexSaveState(c,req.params.id,next);await c.query('COMMIT');res.json({message:'Compra especial rechazada'})}catch(e){try{await c.query('ROLLBACK')}catch(_){}res.status(400).json({error:e.message})}finally{c.release()}});
app.post('/api/user/special-plans/:planId/purchase',authenticate,async(req,res)=>{const c=await pool.connect();try{await c.query('BEGIN');const cat=await apexReadCatalog(c),p=cat.special.find(x=>x.id===req.params.planId);if(!p||!p.visible||p.agotado)throw Error('Este Plan Especial no está disponible');const q=await c.query('SELECT * FROM users WHERE id=$1 FOR UPDATE',[req.userId]);const u=q.rows[0],st=apexState(u.apex_special_states,p.id);if(['pending_authorization','active','ready','claim_requested'].includes(st.status)||st.status==='completed')throw Error('Ya tienes una solicitud o un plan activo para este plan');if(Number(u.balance||0)<p.amount)throw Error('Saldo insuficiente');const now=new Date().toISOString(),next={...st,status:'pending_authorization',requestedAt:now,checkins:0,earned:0,lastCheckin:null,startDate:apexDate(p.startDate)||apexDate(new Date())},hist=Array.isArray(u.historial_detallado)?u.historial_detallado:[];hist.push({tipo:'plan_especial_compra',concepto:'Solicitud de compra: '+p.nombre,monto:p.amount,fecha:now,estado:'pendiente_autorizacion'});await apexSaveState(c,req.userId,next);const saved=await c.query('UPDATE users SET historial_detallado=$1::jsonb WHERE id=$2 RETURNING *',[JSON.stringify(hist),req.userId]);await c.query('COMMIT');res.json({message:'Solicitud enviada a autorización',plan:p,state:apexViewState(p,next),user:saved.rows[0]})}catch(e){try{await c.query('ROLLBACK')}catch(_){}res.status(400).json({error:e.message})}finally{c.release()}});
app.post('/api/user/special-plans/:planId/checkin',authenticate,async(req,res)=>{const c=await pool.connect();try{await c.query('BEGIN');const cat=await apexReadCatalog(c),p=cat.special.find(x=>x.id===req.params.planId),q=await c.query('SELECT * FROM users WHERE id=$1 FOR UPDATE',[req.userId]);if(!p||!q.rows.length)throw Error('Plan Especial no encontrado');if(q.rows[0].produccion_pausada===true)throw Error('Privilegios insuficientes, comunícate con tu gerente');const st=apexState(q.rows[0].apex_special_states,p.id);if(st.status!=='active')throw Error('El plan no está activo');apexCheckinState(st,p);const perCheckin=Math.max(0,Math.round(Number(p.pointsPerCheckin??p.daily??0))),points=Math.max(0,perCheckin*Number(st.checkins||0)-Number(st.pointsAwarded||0));st.pointsAwarded=Number(st.pointsAwarded||0)+points;await apexSaveState(c,req.userId,st);if(points)await c.query('UPDATE users SET puntos=COALESCE(puntos,0)+$1 WHERE id=$2',[points,req.userId]);await c.query('COMMIT');res.json({message:'Check-in diario registrado',state:apexViewState(p,st),plan:p})}catch(e){try{await c.query('ROLLBACK')}catch(_){}res.status(400).json({error:e.message})}finally{c.release()}});
app.post('/api/user/special-plans/:planId/claim',authenticate,async(req,res)=>{const c=await pool.connect();try{await c.query('BEGIN');const cat=await apexReadCatalog(c),p=cat.special.find(x=>x.id===req.params.planId),q=await c.query('SELECT * FROM users WHERE id=$1 FOR UPDATE',[req.userId]);if(!p||!q.rows.length)throw Error('Plan Especial no encontrado');const u=q.rows[0],st=apexState(u.apex_special_states,p.id),v=apexWindow(p,st),today=apexDate(new Date());if(u.produccion_pausada===true)throw Error('Privilegios insuficientes, comunícate con tu gerente');if(today!==v.endDate)throw Error('El cobro solo estará disponible en la fecha límite del plan: '+v.endDate);if(Number(st.checkins||0)<Number(v.calendarDays||p.days))throw Error('Completa todos los check-ins requeridos antes de solicitar el cobro');if(st.status==='active')st.status='ready';if(!['ready','claim_requested'].includes(st.status))throw Error('No hay ganancias disponibles para cobrar');if(st.status==='claim_requested')throw Error('La solicitud de cobro ya está pendiente');const now=new Date().toISOString(),next={...st,status:'claim_requested',claimRequestedAt:now},gross=Number(st.earned||0),hist=Array.isArray(u.historial_detallado)?u.historial_detallado:[];hist.push({tipo:'plan_especial_cobro_solicitado',concepto:'Solicitud de cobro: '+p.nombre,monto:gross,montoBruto:gross,comision:Number((gross*.23).toFixed(2)),fecha:now,estado:'pendiente_aprobacion'});await apexSaveState(c,req.userId,next);await c.query('UPDATE users SET historial_detallado=$1::jsonb WHERE id=$2',[JSON.stringify(hist),req.userId]);await c.query('COMMIT');res.json({message:'Solicitud de cobro enviada',state:apexViewState(p,next)})}catch(e){try{await c.query('ROLLBACK')}catch(_){}res.status(400).json({error:e.message})}finally{c.release()}});
app.get('/api/admin/special-plans/participants',authenticate,isAdmin,async(req,res)=>{try{await ensureApexPlansV2();const q=await pool.query(`SELECT id,nombre,apellido,telefono,apex_special_states FROM users WHERE COALESCE(apex_special_states,'[]'::jsonb)<>'[]'::jsonb ORDER BY nombre,apellido,id`);res.json({users:q.rows.map(u=>({id:u.id,nombre:u.nombre||'',apellido:u.apellido||'',telefono:u.telefono||'',states:Array.isArray(u.apex_special_states)?u.apex_special_states:[]}))})}catch(e){res.status(500).json({error:'No se pudo cargar la lista de usuarios'})}});
app.post('/api/admin/user/:id/special-plans/:planId/add-checkins',authenticate,isAdmin,async(req,res)=>{const c=await pool.connect();try{await c.query('BEGIN');const cat=await apexReadCatalog(c),p=cat.special.find(x=>x.id===req.params.planId),q=await c.query('SELECT * FROM users WHERE id=$1 FOR UPDATE',[req.params.id]);if(!p||!q.rows.length)throw Error('Plan o usuario no encontrado');const st=apexState(q.rows[0].apex_special_states,p.id),count=Math.floor(Number(req.body.count));if(!['active','ready','expired'].includes(st.status))throw Error('El plan del usuario no admite check-ins adicionales');if(!Number.isInteger(count)||count<1||count>365)throw Error('Indica una cantidad válida entre 1 y 365');const total=Number(p.days||1)+Number(st.extraDays||0);if(Number(st.checkins||0)+count>total)throw Error('La cantidad supera los check-ins que le faltan');st.checkins=Number(st.checkins||0)+count;st.earned=Number((Number(st.earned||0)+count*Number(p.daily||0)).toFixed(2));st.adminAddedCheckins=Number(st.adminAddedCheckins||0)+count;st.adminCheckinsAddedAt=new Date().toISOString();st.status=st.checkins>=total?'ready':'active';const today=apexDate(new Date()),base=apexAddOperatingDays(today,1,p.weekdays);st.claimDeadline=base>apexWindow(p,st).endDate?base:apexWindow(p,st).endDate;const perCheckin=Math.max(0,Math.round(Number(p.pointsPerCheckin??p.daily??0))),points=Math.max(0,perCheckin*Number(st.checkins||0)-Number(st.pointsAwarded||0));st.pointsAwarded=Number(st.pointsAwarded||0)+points;await apexSaveState(c,req.params.id,st);if(points)await c.query('UPDATE users SET puntos=COALESCE(puntos,0)+$1 WHERE id=$2',[points,req.params.id]);await c.query('COMMIT');res.json({message:'Check-ins agregados y puntos acreditados',points,state:apexViewState(p,st)})}catch(e){try{await c.query('ROLLBACK')}catch(_){}res.status(400).json({error:e.message})}finally{c.release()}});
app.post('/api/admin/user/:id/special-plans/:planId/add-days',authenticate,isAdmin,async(req,res)=>{const c=await pool.connect();try{await c.query('BEGIN');const cat=await apexReadCatalog(c),p=cat.special.find(x=>x.id===req.params.planId),q=await c.query('SELECT * FROM users WHERE id=$1 FOR UPDATE',[req.params.id]);if(!p||!q.rows.length)throw Error('Plan o usuario no encontrado');const st=apexState(q.rows[0].apex_special_states,p.id),days=Math.floor(Number(req.body.days));if(!['active','ready'].includes(st.status))throw Error('Solo se pueden agregar días a un plan activo');if(!Number.isInteger(days)||days<1||days>365)throw Error('Indica entre 1 y 365 días');st.extraDays=Number(st.extraDays||0)+days;st.status='active';st.daysAddedAt=new Date().toISOString();st.daysAddedBy=req.userId;await apexSaveState(c,req.params.id,st);await c.query('COMMIT');res.json({message:'Días adicionales agregados',state:apexViewState(p,st)})}catch(e){try{await c.query('ROLLBACK')}catch(_){}res.status(400).json({error:e.message})}finally{c.release()}});
app.post('/api/admin/user/:id/special-plans/:planId/claim/approve',authenticate,isAdmin,async(req,res)=>{const c=await pool.connect();try{await c.query('BEGIN');const cat=await apexReadCatalog(c),p=cat.special.find(x=>x.id===req.params.planId),q=await c.query('SELECT * FROM users WHERE id=$1 FOR UPDATE',[req.params.id]);if(!p||!q.rows.length)throw Error('Plan o usuario no encontrado');const u=q.rows[0],st=apexState(u.apex_special_states,p.id);if(st.status!=='claim_requested')throw Error('No hay una solicitud de cobro pendiente');const gross=Number(st.earned||0),fee=Number((gross*.23).toFixed(2)),net=Number((gross-fee).toFixed(2)),hist=Array.isArray(u.historial_detallado)?u.historial_detallado:[];hist.push({tipo:'plan_especial',concepto:'Cobro aprobado: '+p.nombre,monto:net,montoBruto:gross,comision:fee,fecha:new Date().toISOString(),estado:'acreditado'});const next={...st,status:'completed',earned:0,claimedAt:new Date().toISOString()};await apexSaveState(c,req.params.id,next);const r=await c.query('UPDATE users SET balance=COALESCE(balance,0)+$1,total_ganado=COALESCE(total_ganado,0)+$1,ganado_semanal=COALESCE(ganado_semanal,0)+$1,historial_detallado=$2::jsonb WHERE id=$3 RETURNING *',[net,JSON.stringify(hist),req.params.id]);await c.query('COMMIT');res.json({message:'Cobro aprobado y acreditado',gross,fee,net,state:apexViewState(p,next),user:r.rows[0]})}catch(e){try{await c.query('ROLLBACK')}catch(_){}res.status(400).json({error:e.message})}finally{c.release()}});
app.post('/api/admin/user/:id/special-plans/:planId/claim/reject',authenticate,isAdmin,async(req,res)=>{const c=await pool.connect();try{await c.query('BEGIN');const cat=await apexReadCatalog(c),p=cat.special.find(x=>x.id===req.params.planId),q=await c.query('SELECT * FROM users WHERE id=$1 FOR UPDATE',[req.params.id]);if(!p||!q.rows.length)throw Error('Plan o usuario no encontrado');const u=q.rows[0],st=apexState(u.apex_special_states,p.id);if(st.status!=='claim_requested')throw Error('No hay una solicitud pendiente');st.status='ready';st.claimRejectedAt=new Date().toISOString();await apexSaveState(c,req.params.id,st);await c.query('COMMIT');res.json({message:'Cobro rechazado',state:apexViewState(p,st)})}catch(e){try{await c.query('ROLLBACK')}catch(_){}res.status(400).json({error:e.message})}finally{c.release()}});
app.post('/api/admin/user/:id/plus-plans/:planId/authorize',authenticate,isAdmin,async(req,res)=>{const c=await pool.connect();try{await c.query('BEGIN');const cat=await apexReadCatalog(c),p=cat.plus.find(x=>x.id===req.params.planId),q=await c.query('SELECT * FROM users WHERE id=$1 FOR UPDATE',[req.params.id]);if(!p||!q.rows.length)throw Error('Plan Plus o usuario no encontrado');const u=q.rows[0],st=apexState(u.apex_plus_states,p.id);if(st.status!=='pending_authorization')throw Error('No hay una compra Plus pendiente');if(Number(u.balance||0)<p.amount)throw Error('El usuario ya no tiene saldo suficiente');const next=apexActivateState(st,p,new Date()),hist=Array.isArray(u.historial_detallado)?u.historial_detallado:[];hist.push({tipo:'plan_plus_autorizado',concepto:'Compra autorizada: '+p.nombre,monto:p.amount,fecha:new Date().toISOString(),estado:'autorizado'});await apexSaveState(c,req.params.id,next,'apex_plus_states');const saved=await c.query('UPDATE users SET balance=COALESCE(balance,0)-$1,historial_detallado=$2::jsonb WHERE id=$3 RETURNING *',[p.amount,JSON.stringify(hist),req.params.id]);await apexGrantPlatformAccess(c,req.params.id,365);await c.query('COMMIT');res.json({message:'Plan Plus activado',state:apexViewState(p,next),user:saved.rows[0]})}catch(e){try{await c.query('ROLLBACK')}catch(_){}res.status(400).json({error:e.message})}finally{c.release()}});
app.post('/api/admin/user/:id/plus-plans/:planId/reject-purchase',authenticate,isAdmin,async(req,res)=>{const c=await pool.connect();try{await c.query('BEGIN');const cat=await apexReadCatalog(c),p=cat.plus.find(x=>x.id===req.params.planId),q=await c.query('SELECT * FROM users WHERE id=$1 FOR UPDATE',[req.params.id]);if(!p||!q.rows.length)throw Error('Plan Plus o usuario no encontrado');const st=apexState(q.rows[0].apex_plus_states,p.id);if(st.status!=='pending_authorization')throw Error('No hay una compra Plus pendiente');const next={...st,status:'none',rejectedAt:new Date().toISOString()};await apexSaveState(c,req.params.id,next,'apex_plus_states');await c.query('COMMIT');res.json({message:'Compra Plus rechazada'})}catch(e){try{await c.query('ROLLBACK')}catch(_){}res.status(400).json({error:e.message})}finally{c.release()}});
app.post('/api/user/plus-plans/:planId/purchase',authenticate,async(req,res)=>{const c=await pool.connect();try{await c.query('BEGIN');const cat=await apexReadCatalog(c),p=cat.plus.find(x=>x.id===req.params.planId),q=await c.query('SELECT * FROM users WHERE id=$1 FOR UPDATE',[req.userId]);if(!p||!q.rows.length||!p.visible||p.agotado)throw Error('Este Plan Plus no está disponible');const u=q.rows[0],st=apexState(u.apex_plus_states,p.id);if(['pending_authorization','active','ready','claim_requested','completed'].includes(st.status))throw Error('Ya tienes una solicitud o un Plan Plus activo');if(Number(u.balance||0)<p.amount)throw Error('Saldo insuficiente');const next={...st,status:'pending_authorization',requestedAt:new Date().toISOString(),checkins:0,earned:0,lastCheckin:null,startDate:apexDate(p.startDate)||apexDate(new Date())},hist=Array.isArray(u.historial_detallado)?u.historial_detallado:[];hist.push({tipo:'plan_plus_compra',concepto:'Solicitud de compra: '+p.nombre,monto:p.amount,fecha:new Date().toISOString(),estado:'pendiente_autorizacion'});await apexSaveState(c,req.userId,next,'apex_plus_states');const saved=await c.query('UPDATE users SET historial_detallado=$1::jsonb WHERE id=$2 RETURNING *',[JSON.stringify(hist),req.userId]);await c.query('COMMIT');res.json({message:'Solicitud de Plan Plus enviada',plan:p,state:apexViewState(p,next),user:saved.rows[0]})}catch(e){try{await c.query('ROLLBACK')}catch(_){}res.status(400).json({error:e.message})}finally{c.release()}});
app.post('/api/user/plus-plans/:planId/checkin',authenticate,async(req,res)=>{const c=await pool.connect();try{await c.query('BEGIN');const cat=await apexReadCatalog(c),p=cat.plus.find(x=>x.id===req.params.planId),q=await c.query('SELECT * FROM users WHERE id=$1 FOR UPDATE',[req.userId]);if(!p||!q.rows.length)throw Error('Plan Plus no encontrado');if(q.rows[0].produccion_pausada===true)throw Error('Privilegios insuficientes, comunícate con tu gerente');const st=apexState(q.rows[0].apex_plus_states,p.id);if(st.status!=='active')throw Error('El Plan Plus no está activo');apexCheckinState(st,p);await apexSaveState(c,req.userId,st,'apex_plus_states');await c.query('COMMIT');res.json({message:'Check-in Plus diario registrado',state:apexViewState(p,st),plan:p})}catch(e){try{await c.query('ROLLBACK')}catch(_){}res.status(400).json({error:e.message})}finally{c.release()}});
app.post('/api/user/plus-plans/:planId/claim',authenticate,async(req,res)=>{const c=await pool.connect();try{await c.query('BEGIN');const cat=await apexReadCatalog(c),p=cat.plus.find(x=>x.id===req.params.planId),q=await c.query('SELECT * FROM users WHERE id=$1 FOR UPDATE',[req.userId]);if(!p||!q.rows.length)throw Error('Plan Plus no encontrado');const u=q.rows[0],st=apexState(q.rows[0].apex_plus_states,p.id),view=apexViewState(p,st);if(u.produccion_pausada===true)throw Error('Privilegios insuficientes, comunícate con tu gerente');if(!['active','ready'].includes(st.status)||Number(st.earned||0)<=0)throw Error('No hay ganancias disponibles para cobrar');if(!view.claimable)throw Error('El próximo cobro estará disponible en '+view.daysUntilClaim+' día(s), a partir del '+view.nextClaimDate);const now=new Date().toISOString(),next={...st,status:'claim_requested',claimRequestedAt:now},gross=Number(st.earned||0),hist=Array.isArray(u.historial_detallado)?u.historial_detallado:[];hist.push({tipo:'plan_plus_cobro_solicitado',concepto:'Solicitud de cobro Plus: '+p.nombre,monto:gross,montoBruto:gross,comision:Number((gross*.05).toFixed(2)),porcentajeComision:5,fecha:new Date().toISOString(),estado:'pendiente_aprobacion'});await apexSaveState(c,req.userId,next,'apex_plus_states');await c.query('UPDATE users SET historial_detallado=$1::jsonb WHERE id=$2',[JSON.stringify(hist),req.userId]);await c.query('COMMIT');res.json({message:'Solicitud de cobro Plus enviada',state:apexViewState(p,next)})}catch(e){try{await c.query('ROLLBACK')}catch(_){}res.status(400).json({error:e.message})}finally{c.release()}});
app.post('/api/admin/user/:id/plus-plans/:planId/claim/approve',authenticate,isAdmin,async(req,res)=>{const c=await pool.connect();try{await c.query('BEGIN');const cat=await apexReadCatalog(c),p=cat.plus.find(x=>x.id===req.params.planId),q=await c.query('SELECT * FROM users WHERE id=$1 FOR UPDATE',[req.params.id]);if(!p||!q.rows.length)throw Error('Plan Plus o usuario no encontrado');const u=q.rows[0],st=apexState(u.apex_plus_states,p.id);if(st.status!=='claim_requested')throw Error('No hay un cobro Plus pendiente');const gross=Number(st.earned||0),fee=Number((gross*.05).toFixed(2)),net=Number((gross-fee).toFixed(2)),claimedAt=new Date().toISOString(),next={...st,status:Number(st.checkins||0)>=p.days?'completed':'active',earned:0,claimedAt,lastClaimAt:apexDate(claimedAt)},hist=Array.isArray(u.historial_detallado)?u.historial_detallado:[];hist.push({tipo:'plan_plus',concepto:'Cobro Plus aprobado: '+p.nombre,monto:net,montoBruto:gross,comision:fee,porcentajeComision:5,fecha:new Date().toISOString(),estado:'acreditado'});await apexSaveState(c,req.params.id,next,'apex_plus_states');const r=await c.query('UPDATE users SET balance=COALESCE(balance,0)+$1,total_ganado=COALESCE(total_ganado,0)+$1,ganado_semanal=COALESCE(ganado_semanal,0)+$1,historial_detallado=$2::jsonb WHERE id=$3 RETURNING *',[net,JSON.stringify(hist),req.params.id]);await c.query('COMMIT');res.json({message:'Cobro Plus aprobado y acreditado',gross,fee,net,state:apexViewState(p,next),user:r.rows[0]})}catch(e){try{await c.query('ROLLBACK')}catch(_){}res.status(400).json({error:e.message})}finally{c.release()}});
app.post('/api/admin/user/:id/plus-plans/:planId/claim/reject',authenticate,isAdmin,async(req,res)=>{const c=await pool.connect();try{await c.query('BEGIN');const cat=await apexReadCatalog(c),p=cat.plus.find(x=>x.id===req.params.planId),q=await c.query('SELECT * FROM users WHERE id=$1 FOR UPDATE',[req.params.id]);if(!p||!q.rows.length)throw Error('Plan Plus o usuario no encontrado');const u=q.rows[0],st=apexState(u.apex_plus_states,p.id);if(st.status!=='claim_requested')throw Error('No hay un cobro Plus pendiente');st.status=Number(st.checkins||0)>=p.days?'ready':'active';st.claimRejectedAt=new Date().toISOString();await apexSaveState(c,req.params.id,st,'apex_plus_states');await c.query('COMMIT');res.json({message:'Cobro Plus rechazado',state:apexViewState(p,st)})}catch(e){try{await c.query('ROLLBACK')}catch(_){}res.status(400).json({error:e.message})}finally{c.release()}});

// SOLICITUDES CENTRALIZADAS: APROBAR O RECHAZAR CANJES
app.post('/api/admin/user/:id/redeem/approve', authenticate, isAdmin, async (req,res)=>{
    const client=await pool.connect();
    try{
        await client.query('BEGIN');
        const q=await client.query('SELECT * FROM users WHERE id=$1 FOR UPDATE',[req.params.id]);
        if(!q.rows.length) throw new Error('Usuario no encontrado');
        const u=q.rows[0], list=Array.isArray(u.canjes_realizados)?u.canjes_realizados:[], index=Number(req.body.index), item=list[index];
        if(!item||String(item.estado||'').toLowerCase()!=='pendiente') throw new Error('Canje pendiente no encontrado');
        item.estado='aprobado'; item.fechaAprobacion=new Date().toISOString(); item.notaAdmin=String(req.body.nota||''); list[index]=item;
        const monto=Math.max(0,Number(item.monto||item.montoNeto||0));
        const hist=Array.isArray(u.historial_detallado)?u.historial_detallado:[];
        hist.push({tipo:'canje',concepto:'Canje aprobado: '+String(item.nombre||'Canje'),monto, montoBruto:Number(item.montoBruto||monto),comision:Number(item.comision||0),fecha:new Date().toISOString(),estado:'acreditado'});
        const r=await client.query('UPDATE users SET balance=COALESCE(balance,0)+$1,total_ganado=COALESCE(total_ganado,0)+$1,canjes_realizados=$2::jsonb,historial_detallado=$3::jsonb WHERE id=$4 RETURNING *',[monto,JSON.stringify(list),JSON.stringify(hist),u.id]);
        await client.query('COMMIT'); res.json({message:'Canje aprobado y acreditado',user:publicUserData(r.rows[0])});
    }catch(e){try{await client.query('ROLLBACK')}catch(_){}res.status(400).json({error:e.message||'No se pudo aprobar el canje'});}finally{client.release();}
});
app.post('/api/admin/user/:id/redeem/reject', authenticate, isAdmin, async (req,res)=>{
    const client=await pool.connect();
    try{
        await client.query('BEGIN');
        const q=await client.query('SELECT * FROM users WHERE id=$1 FOR UPDATE',[req.params.id]);
        if(!q.rows.length) throw new Error('Usuario no encontrado');
        const u=q.rows[0], list=Array.isArray(u.canjes_realizados)?u.canjes_realizados:[], index=Number(req.body.index), item=list[index];
        if(!item||String(item.estado||'').toLowerCase()!=='pendiente') throw new Error('Canje pendiente no encontrado');
        item.estado='rechazado'; item.fechaRechazo=new Date().toISOString(); item.notaAdmin=String(req.body.nota||''); list[index]=item;
        const puntos=Math.max(0,Number(item.puntos||0));
        const r=await client.query('UPDATE users SET puntos=COALESCE(puntos,0)+$1,canjes_realizados=$2::jsonb WHERE id=$3 RETURNING *',[puntos,JSON.stringify(list),u.id]);
        await client.query('COMMIT'); res.json({message:'Canje rechazado y puntos devueltos',user:publicUserData(r.rows[0])});
    }catch(e){try{await client.query('ROLLBACK')}catch(_){}res.status(400).json({error:e.message||'No se pudo rechazar el canje'});}finally{client.release();}
});

// INICIAR SERVIDOR
// ============================================================
app.post('/api/user/achievements/claim', authenticate, async (req,res)=>{
  const logroId=String(req.body?.logroId||req.body?.id||'').trim(); if(!logroId)return res.status(400).json({error:'Logro requerido'});
  const client=await pool.connect();
  try{await client.query('BEGIN');const q=await client.query('SELECT * FROM users WHERE id=$1 FOR UPDATE',[req.userId]);if(!q.rows.length)throw new Error('Usuario no encontrado');const u=q.rows[0],assigned=Array.isArray(u.logros_asignados)?u.logros_asignados:[],index=assigned.findIndex(x=>String(x?.id??x?.logroId??x?.logro_id??x)===logroId);if(index<0)throw new Error('Logro no encontrado');const logro=typeof assigned[index]==='object'?{...assigned[index]}:{id:logroId},reclaimed=Array.isArray(u.logros_reclamados)?u.logros_reclamados:[];if(logro.reclamado||reclaimed.some(x=>String(typeof x==='object'?(x.id||x.logroId):x)===logroId))throw new Error('Este logro ya fue reclamado');const tipo=String(logro.tipo||'').toLowerCase(),isPlan=tipo==='plan'||/tener\s*plan/i.test(String(logro.nombre||'')),completed=['completado','completada','completed'].includes(String(logro.estado||'').toLowerCase())||logro.completado===true||isPlan&&u.plan&&!/^sin[_ ]?plan$/i.test(String(u.plan));if(!completed)throw new Error('El logro aún no está completado');const reward=Math.max(0,Number(logro.recompensa??logro.cantidad??logro.premio??0)||0);if(reward<=0)throw new Error('El logro no tiene recompensa válida');const rewardType=String(logro.recompensa_tipo||logro.tipo_recompensa||'puntos').toLowerCase(),liquidacion=rewardType==='usdt'?liquidarRecompensaUSDT(reward):{montoBruto:0,comision:0,montoNeto:0},neto=rewardType==='usdt'?liquidacion.montoNeto:0,pts=rewardType==='usdt'?0:Math.floor(reward),now=new Date().toISOString();logro.estado='reclamado';logro.reclamado=true;logro.reclamadoEn=now;assigned[index]=logro;const out=await client.query(`UPDATE users SET balance=COALESCE(balance,0)+$1,puntos=COALESCE(puntos,0)+$2,total_ganado=COALESCE(total_ganado,0)+$1,ganado_semanal=CASE WHEN COALESCE(ganado_semanal_inicio,DATE '1900-01-01')<DATE_TRUNC('week',CURRENT_TIMESTAMP AT TIME ZONE 'America/Lima')::date THEN $1 ELSE COALESCE(ganado_semanal,0)+$1 END,ganado_semanal_inicio=DATE_TRUNC('week',CURRENT_TIMESTAMP AT TIME ZONE 'America/Lima')::date,logros_asignados=$3::jsonb,logros_reclamados=$4::jsonb WHERE id=$5 RETURNING *`,[neto,pts,JSON.stringify(assigned),JSON.stringify(reclaimed.concat({id:logroId,nombre:logro.nombre||'',recompensa:reward,montoNeto:neto,comision:liquidacion.comision,recompensa_tipo:rewardType,fecha:now})),req.userId]);const item={tipo:'logro',concepto:rewardType==='usdt'?`Recompensa de logro: ${logro.nombre||logroId} · ${reward.toFixed(2)} - 23% = ${neto.toFixed(2)} USDT`:`Recompensa de logro: ${logro.nombre||logroId}`,monto:neto,montoBruto:liquidacion.montoBruto,comision:liquidacion.comision,porcentajeComision:rewardType==='usdt'?APEX_REWARD_COMMISSION_PERCENT:0,puntos:pts,fecha:now,estado:'acreditado'};const row=out.rows[0],hist=Array.isArray(row.historial_detallado)?row.historial_detallado:[],saved=await client.query('UPDATE users SET historial_detallado=$1::jsonb WHERE id=$2 RETURNING *',[JSON.stringify(hist.concat(item)),req.userId]);await client.query('COMMIT');res.json({message:'Recompensa reclamada',premio:reward,montoNeto:neto,comision:liquidacion.comision,tipo_recompensa:rewardType,user:publicUserData(saved.rows[0])});}catch(e){try{await client.query('ROLLBACK')}catch(_){}console.error('achievement claim',e);res.status(400).json({error:e.message||'No se pudo reclamar el logro'});}finally{client.release();}
});


app.get('/api/admin/loans/summary', authenticate, isAdmin, async (req,res)=>{
    try { await ensureApexLoansSchema(); const q=await pool.query(`SELECT u.id AS "userId", COALESCE(SUM(l.amount),0)::float AS total_prestado, COALESCE(SUM(l.amount-l.outstanding),0)::float AS total_abonado, COALESCE(SUM(l.outstanding),0)::float AS debe FROM users u LEFT JOIN apex_loans l ON l.user_id=u.id GROUP BY u.id`); res.json({summaries:q.rows}); }
    catch(e){console.error('Apex loan summary:',e);res.status(500).json({error:'No se pudo cargar DEBE'});}
});
app.get('/api/admin/user/:id/loans', authenticate, isAdmin, async (req,res)=>{
    try { await ensureApexLoansSchema(); const userQ=await pool.query('SELECT * FROM users WHERE id=$1',[req.params.id]); if(!userQ.rows.length)return res.status(404).json({error:'Usuario no encontrado'}); const data=await apexUserLoans(req.params.id); res.json({user:userQ.rows[0],...data}); }
    catch(e){console.error('Apex admin loans:',e);res.status(500).json({error:'No se pudo cargar los préstamos'});}
});
app.post('/api/admin/user/:id/loans', authenticate, isAdmin, async (req,res)=>{
    const client=await pool.connect(); try { await ensureApexLoansSchema(); const userId=Number(req.params.id),amount=Number(String(req.body.amount??'').replace(',','.')),issuedAt=req.body.issuedAt?new Date(req.body.issuedAt):new Date(); if(!Number.isInteger(userId)||!Number.isFinite(amount)||amount<=0||Number.isNaN(issuedAt.getTime()))return res.status(400).json({error:'Usuario, monto y fecha válidos son obligatorios'}); await client.query('BEGIN'); const uq=await client.query('SELECT * FROM users WHERE id=$1 FOR UPDATE',[userId]); if(!uq.rows.length)throw Error('Usuario no encontrado'); const inserted=await client.query('INSERT INTO apex_loans(user_id,amount,outstanding,issued_at,created_by) VALUES($1,$2,$2,$3,$4) RETURNING *',[userId,amount,issuedAt,req.userId]); const u=uq.rows[0],hist=Array.isArray(u.historial_detallado)?u.historial_detallado:[];hist.push(loanHistoryItem('prestamo_otorgado',amount,'Préstamo otorgado',issuedAt,inserted.rows[0].id)); const updated=await client.query('UPDATE users SET balance=COALESCE(balance,0)+$1,historial_detallado=$2::jsonb WHERE id=$3 RETURNING *',[amount,JSON.stringify(hist),userId]); await client.query('COMMIT');res.json({loan:inserted.rows[0],user:updated.rows[0]}); } catch(e){try{await client.query('ROLLBACK')}catch(_){}console.error('Apex create loan:',e);res.status(500).json({error:e.message||'No se pudo registrar el préstamo'});} finally{client.release();}
});
app.post('/api/admin/loans/:loanId/payments', authenticate, isAdmin, async (req,res)=>{
    const client=await pool.connect(); try { await ensureApexLoansSchema(); const loanId=Number(req.params.loanId),amount=Number(String(req.body.amount??'').replace(',','.')),paidAt=req.body.paidAt?new Date(req.body.paidAt):new Date(); if(!Number.isInteger(loanId)||!Number.isFinite(amount)||amount<=0||Number.isNaN(paidAt.getTime()))return res.status(400).json({error:'Préstamo, monto y fecha válidos son obligatorios'}); await client.query('BEGIN'); const lq=await client.query('SELECT * FROM apex_loans WHERE id=$1 FOR UPDATE',[loanId]);if(!lq.rows.length)throw Error('Préstamo no encontrado');const loan=lq.rows[0],outstanding=Number(loan.outstanding);if(amount>outstanding+0.000001)throw Error('El abono supera la deuda pendiente');const uq=await client.query('SELECT * FROM users WHERE id=$1 FOR UPDATE',[loan.user_id]);const u=uq.rows[0],balance=Number(u.balance||0);if(amount>balance+0.000001)throw Error('Saldo insuficiente para realizar el abono');await client.query('INSERT INTO apex_loan_payments(loan_id,user_id,amount,paid_at,created_by) VALUES($1,$2,$3,$4,$5)',[loanId,loan.user_id,amount,paidAt,req.userId]);const next=Math.max(0,outstanding-amount),hist=Array.isArray(u.historial_detallado)?u.historial_detallado:[];hist.push(loanHistoryItem('abono_prestamo',amount,'Abono de préstamo',paidAt,loanId));await client.query('UPDATE apex_loans SET outstanding=$1,status=$2,updated_at=NOW() WHERE id=$3',[next,next<=0.000001?'pagado':'pendiente',loanId]);const updated=await client.query('UPDATE users SET balance=COALESCE(balance,0)-$1,historial_detallado=$2::jsonb WHERE id=$3 RETURNING *',[amount,JSON.stringify(hist),loan.user_id]);await client.query('COMMIT');res.json({success:true,debe:next,user:updated.rows[0]||null}); } catch(e){try{await client.query('ROLLBACK')}catch(_){}console.error('Apex payment:',e);res.status(400).json({error:e.message||'No se pudo registrar el abono'});} finally{client.release();}
});
app.post('/api/admin/loans/:loanId/adjust', authenticate, isAdmin, async (req,res)=>{
    const client=await pool.connect(); try { await ensureApexLoansSchema();const loanId=Number(req.params.loanId),delta=Number(String(req.body.delta??'').replace(',','.')),date=req.body.date?new Date(req.body.date):new Date(),note=String(req.body.note||'Ajuste de préstamo').trim();if(!Number.isInteger(loanId)||!Number.isFinite(delta)||delta===0||Number.isNaN(date.getTime()))return res.status(400).json({error:'Ajuste y fecha válidos son obligatorios'});await client.query('BEGIN');const lq=await client.query('SELECT * FROM apex_loans WHERE id=$1 FOR UPDATE',[loanId]);if(!lq.rows.length)throw Error('Préstamo no encontrado');const loan=lq.rows[0],next=Number(loan.outstanding)+delta;if(next<0)throw Error('El ajuste no puede dejar la deuda negativa');const uq=await client.query('SELECT * FROM users WHERE id=$1 FOR UPDATE',[loan.user_id]),u=uq.rows[0],nextBalance=Number(u.balance||0)+delta;if(nextBalance<0)throw Error('El ajuste no puede dejar el saldo negativo');const hist=Array.isArray(u.historial_detallado)?u.historial_detallado:[];hist.push(loanHistoryItem('ajuste_prestamo',delta,note,date,loanId));await client.query('UPDATE apex_loans SET outstanding=$1,status=$2,updated_at=NOW() WHERE id=$3',[next,next<=0.000001?'pagado':'pendiente',loanId]);const updated=await client.query('UPDATE users SET balance=$1,historial_detallado=$2::jsonb WHERE id=$3 RETURNING *',[nextBalance,JSON.stringify(hist),loan.user_id]);await client.query('COMMIT');res.json({success:true,debe:next,balance:nextBalance,user:updated.rows[0]||null});}catch(e){try{await client.query('ROLLBACK')}catch(_){}console.error('Apex adjustment:',e);res.status(400).json({error:e.message||'No se pudo aplicar el ajuste'});}finally{client.release();}
});


app.listen(port, '0.0.0.0', () => {
  console.log(`Servidor corriendo en puerto ${port}`);
});
