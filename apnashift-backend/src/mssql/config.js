// MS SQL Server connection config — env only, never hard-coded.
// No defaults for user/password (refuse to connect without them).
export function isMssqlConfigured() {
  return !!(process.env.MSSQL_USER && process.env.MSSQL_PASSWORD);
}

export function mssqlConfig() {
  if (!isMssqlConfigured()) {
    throw new Error('MSSQL_USER / MSSQL_PASSWORD khaali hai — .env me set karo.');
  }
  // Static TCP port wins over instance name (no SQL Browser needed).
  const portRaw = process.env.MSSQL_PORT ?? '';
  const port = portRaw === '' ? undefined : Number(portRaw);
  // Secure-by-default TLS (review H2): env chhodo to encrypt=true + cert
  // validated. Local self-signed SQL Express ke liye explicit
  // MSSQL_ENCRYPT=false + MSSQL_TRUST_CERT=true chahiye. Production me
  // trustServerCertificate=true REFUSED (cert spoof hone ka rasta band).
  const encrypt = (process.env.MSSQL_ENCRYPT ?? 'true') === 'true';
  const trustServerCertificate = (process.env.MSSQL_TRUST_CERT ?? 'false') === 'true';
  if (process.env.NODE_ENV === 'production' && trustServerCertificate) {
    throw new Error('MSSQL_TRUST_CERT=true production me allowed nahi — server certificate validate karo.');
  }
  return {
    user: process.env.MSSQL_USER,
    password: process.env.MSSQL_PASSWORD,
    server: process.env.MSSQL_SERVER ?? 'localhost',
    ...(port ? { port } : {}),
    database: process.env.MSSQL_DATABASE ?? 'ApnaShift',
    options: {
      instanceName: port ? undefined : process.env.MSSQL_INSTANCE || undefined,
      encrypt,
      trustServerCertificate,
      connectTimeout: process.env.MSSQL_CONNECT_TIMEOUT
        ? Number(process.env.MSSQL_CONNECT_TIMEOUT)
        : 8000,
      requestTimeout: 30000,
    },
    pool: { max: 5, min: 0, idleTimeoutMillis: 30000 },
  };
}

// Safe summary for health output (no secrets — names only).
export function mssqlTarget() {
  const server = process.env.MSSQL_SERVER ?? 'localhost';
  const instance = process.env.MSSQL_INSTANCE ?? '';
  return {
    server: instance ? `${server}\\${instance}` : server,
    database: process.env.MSSQL_DATABASE ?? 'ApnaShift',
  };
}
