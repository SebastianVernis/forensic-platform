# Forensic Platform — Arquitectura

## Stack

| Capa | Tecnología | Justificación |
|------|-----------|---------------|
| Frontend | HTML + CSS + JS vanilla | Sin frameworks, máximo control, cacheable en Pages |
| API | Cloudflare Workers (Hono) | Edge compute, <1ms cold start, D1 bindings |
| Auth | Web Crypto API + Argon2id (WASM) | Máxima seguridad, sin dependencias externas |
| DB | Cloudflare D1 (SQLite) | Serverless, 10GB/database, $0.75/GB/mes |
| Storage | Cloudflare R2 | Documentos, PDFs, exports (S3-compatible) |
| AI Gateway | Cloudflare AI Gateway | Cache, rate limit, fallback entre providers |
| Deploy | Cloudflare Pages + Workers | Git deploys, preview URLs, edge global |

## Flujo de usuario

```
Landing (/)
  → Login (/login)
    → Selector de casos (/dashboard)
      → Caso (/case/:id)
        → Grafo relacional
        → Visor EER
        → Oracle LLM
        → Configuración del caso
      → Gestión de cuenta (/account)
      → Administración (/admin) [solo admin]
```

## Base de datos D1

### Tablas principales

```sql
-- Usuarios
CREATE TABLE users (
  id TEXT PRIMARY KEY,           -- UUID v4
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,   -- Argon2id
  nombre TEXT NOT NULL,
  apellido TEXT NOT NULL,
  telefono TEXT,
  organizacion TEXT,
  role TEXT DEFAULT 'user',      -- user, admin
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  last_login TEXT,
  email_verified INTEGER DEFAULT 0,
  mfa_enabled INTEGER DEFAULT 0,
  mfa_secret TEXT
);

-- Sesiones
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,           -- UUID v4
  user_id TEXT NOT NULL REFERENCES users(id),
  token_hash TEXT NOT NULL,      -- SHA-256 del session token
  expires_at TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  ip_address TEXT,
  user_agent TEXT
);

-- Casos
CREATE TABLE cases (
  id TEXT PRIMARY KEY,           -- UUID v4
  owner_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  description TEXT,
  status TEXT DEFAULT 'active',  -- active, archived, deleted
  config_json TEXT,              -- modelos de IA, umbrales, etc.
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

-- Compartir casos
CREATE TABLE case_shares (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL REFERENCES cases(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  permission TEXT DEFAULT 'read', -- read, write, admin
  shared_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT DEFAULT (datetime('now')),
  UNIQUE(case_id, user_id)
);

-- Documentos del caso
CREATE TABLE documents (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL REFERENCES cases(id),
  filename TEXT NOT NULL,
  file_type TEXT NOT NULL,       -- pdf, txt, img
  file_size INTEGER,
  r2_key TEXT,                   -- ruta en R2
  status TEXT DEFAULT 'pending', -- pending, processing, done, error
  created_at TEXT DEFAULT (datetime('now'))
);

-- Resultados del análisis
CREATE TABLE analysis_results (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL REFERENCES cases(id),
  document_id TEXT REFERENCES documents(id),
  result_type TEXT NOT NULL,     -- inconsistencia, incongruencia, trazabilidad, discrepancia
  severity TEXT,                 -- alta, media, baja
  description TEXT,
  entities_json TEXT,            -- personas, vehiculos, lugares involucrados
  chunk_ref TEXT,                -- referencia al chunk fuente
  created_at TEXT DEFAULT (datetime('now'))
);

-- Entidades detectadas
CREATE TABLE entities (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL REFERENCES cases(id),
  entity_type TEXT NOT NULL,     -- persona, vehiculo, lugar, organizacion
  canonical_name TEXT NOT NULL,
  aliases_json TEXT,             -- variantes del nombre
  metadata_json TEXT,            -- rol, menciones, fuentes
  created_at TEXT DEFAULT (datetime('now'))
);

-- Relaciones entre entidades
CREATE TABLE relationships (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL REFERENCES cases(id),
  from_entity_id TEXT NOT NULL REFERENCES entities(id),
  to_entity_id TEXT NOT NULL REFERENCES entities(id),
  relationship_type TEXT NOT NULL, -- coocurrencia, juridica, victima, lugar, vehiculo
  weight REAL DEFAULT 1.0,
  metadata_json TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);

-- Configuración de IA por caso
CREATE TABLE case_ai_config (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL REFERENCES cases(id),
  config_type TEXT NOT NULL,     -- analysis, mapping, oracle
  provider TEXT NOT NULL,        -- openai, anthropic, ollama, gemini
  model TEXT NOT NULL,
  api_key_encrypted TEXT,        -- encriptado con clave del usuario
  params_json TEXT,              -- temperature, max_tokens, etc.
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

-- Auditoría
CREATE TABLE audit_log (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id),
  action TEXT NOT NULL,
  resource_type TEXT,
  resource_id TEXT,
  details_json TEXT,
  ip_address TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
```

## Seguridad

### Auth
- Password: Argon2id (memory=64MB, iterations=3, parallelism=4)
- Session: UUID v4 token, SHA-256 hash almacenado en DB, HttpOnly cookie
- CSRF: Double-submit cookie pattern
- Rate limit: 5 intentos de login / 15min por IP
- MFA: TOTP (opcional, futuro)

### API
- CORS restrictivo
- Rate limit por usuario (100 req/min)
- Input validation con Zod
- SQL injection prevention (D1 prepared statements)
- XSS prevention (Content-Security-Policy headers)

### Datos
- API keys de IA encriptadas con Web Crypto API (AES-256-GCM)
- Session tokens nunca en localStorage (solo HttpOnly cookies)
- Passwords nunca en logs
- Audit log de todas las acciones sensibles

## Pantallas

1. **Landing** — Hero, features, pricing, CTA
2. **Login** — Email + password, WebAuthn (futuro), MFA
3. **Dashboard** — Lista de casos, crear caso, casos compartidos
4. **Caso** — Tabs: Grafo, EER, Oracle, Configuración
5. **Cuenta** — Datos personales, cambiar contraseña, sesiones activas
6. **Admin** — Gestión de usuarios, estadísticas, audit log
