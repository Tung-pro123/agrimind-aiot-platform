# Run from the repository root. Synthetic records only, no published ports.
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath '.').Path
$dbName = 'agrimind-review-' + [guid]::NewGuid().ToString('N')
$previousPassword = $env:POSTGRES_PASSWORD
$env:POSTGRES_PASSWORD = [guid]::NewGuid().ToString('N')
$started = $false
try {
    docker run --rm --detach --network none --name $dbName --tmpfs /var/lib/postgresql/data -e POSTGRES_PASSWORD postgres:16-alpine
    if ($LASTEXITCODE -ne 0) { throw 'Could not start temporary PostgreSQL instance' }
    $started = $true
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
        docker exec $dbName pg_isready -q -h 127.0.0.1 -U postgres
        if ($LASTEXITCODE -eq 0) { break }
        Start-Sleep -Seconds 1
    }
    if ($LASTEXITCODE -ne 0) { throw 'PostgreSQL did not become ready' }
    @'
import os, pathlib, re, sys, uuid
import psycopg2
sys.path[:0] = ["docs/testing/iot-v2", "Smurf/services/database-saver"]
from review_stream_cases import sample, step, iso, StreamEngineV2
from saver_v2 import persist_derived_message

db = psycopg2.connect(host="127.0.0.1", dbname="postgres", user="postgres",
                      password=os.environ["POSTGRES_PASSWORD"])
schema = pathlib.Path("Smurf/db/migrations/001_roles_and_schema.sql").read_text(encoding="utf8")
with db.cursor() as cur:
    for table in ("tenants", "telemetry_windows", "consumer_offsets"):
        ddl = re.search(r"CREATE TABLE IF NOT EXISTS " + table + r" \(.*?\n\);", schema, re.S)
        if not ddl:
            raise RuntimeError("Update isolated fixture for new DDL: " + table)
        cur.execute(ddl.group())
    cur.execute("INSERT INTO tenants (tenant_id,owner_user_id,name) VALUES ('A',1,'Test')")
db.commit()

engine = StreamEngineV2()
ids = {key: str(uuid.uuid4()) for key in ("farm_id", "zone_id", "device_id")}
def process(event, offset):
    event.update(ids)
    _, windows = step(engine, event)
    for window in windows:
        if window["window_type"] == "TUMBLING_1M":
            persist_derived_message(db, "review", "telemetry.windows.v2", 0, offset, window)

def read():
    with db.cursor() as cur:
        cur.execute("SELECT record_count,(metrics_json->>'soil_moisture_pct_avg')::float FROM telemetry_windows ORDER BY window_start")
        return cur.fetchall()

for t in range(66):
    process(sample(t, seq=t if t < 45 else t + 1), t)
before = read()
print("Before late sample:", before)
assert before == [(60,30.0)]
late = sample(44.5, moisture=90, seq=45)
late["received_at"] = iso(66)
process(late, 66)
after = read()
print("After late sample:", after)
# A closed window can stay immutable or receive a complete recalculation.
assert after == before or (len(after)==1 and after[0][0]==61 and abs(after[0][1]-1890/61)<0.005), after
'@ | docker run --rm -i --network "container:$dbName" -e POSTGRES_PASSWORD -v "${root}:/review:ro" -w /review --entrypoint python agrimind_v2_test-database-saver-v2 -B -
    if ($LASTEXITCODE -ne 0) { throw 'PostgreSQL regression check failed. See output above.' }
}
finally {
    $env:POSTGRES_PASSWORD = $previousPassword
    if ($started) { docker stop --time 3 $dbName | Out-Null }
}
