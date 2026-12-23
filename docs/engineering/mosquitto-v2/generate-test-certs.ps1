# Generates local self-signed test CA + server certificate for mosquitto-v2 (TLS 8883).
# Output files (*.key, *.crt) are gitignored so no private keys enter source control.
$ErrorActionPreference = "Stop"
$certDir = Join-Path $PSScriptRoot "certs"
New-Item -ItemType Directory -Force -Path $certDir | Out-Null

$certAbs = (Resolve-Path $certDir).Path
docker run --rm -v "${certAbs}:/certs" alpine:3.20 sh -c @"
apk add --no-cache openssl >/dev/null &&
openssl req -x509 -nodes -days 365 -newkey rsa:2048 \
  -subj "/CN=AgriMind-Test-CA" \
  -keyout /certs/ca.key -out /certs/ca.crt &&
cat > /tmp/san.cnf <<EOF
[req]
distinguished_name=dn
req_extensions=v3_req
prompt=no
[dn]
CN=mosquitto-v2
[v3_req]
subjectAltName=DNS:mosquitto-v2,DNS:localhost,IP:127.0.0.1
EOF
openssl req -new -nodes -newkey rsa:2048 -config /tmp/san.cnf \
  -keyout /certs/server.key -out /certs/server.csr &&
openssl x509 -req -in /certs/server.csr -CA /certs/ca.crt -CAkey /certs/ca.key \
  -CAcreateserial -out /certs/server.crt -days 365 -extensions v3_req -extfile /tmp/san.cnf &&
chmod 644 /certs/ca.crt /certs/server.crt /certs/server.key &&
rm -f /certs/server.csr
"@
Write-Host "Generated local test TLS certs in $certAbs"
