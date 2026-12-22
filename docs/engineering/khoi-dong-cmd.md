# Khởi động AgriMind bằng PowerShell hoặc CMD trên Windows

## Khởi động nhanh hằng ngày

Nếu Docker Desktop và Ollama đang chạy, chọn **một** khối lệnh theo cửa sổ bạn đang dùng. Nếu vừa bật máy và chưa mở hai ứng dụng này, xem [khởi động sau khi bật máy](#khởi-động-sau-khi-bật-máy).

### PowerShell (dòng lệnh bắt đầu bằng `PS`)

```powershell
Set-Location 'D:\Cac_Cuoc_Thi\HutechGotalent'
docker compose -f Smurf/docker-compose.yml -f docs/engineering/compose.local.yaml up -d
docker compose -f Smurf/docker-compose.yml -f docs/engineering/compose.local.yaml ps -a
Start-Process 'http://localhost:3000'
```

Nếu đã ở thư mục dự án, có thể bỏ qua dòng đầu. Trong các phần bên dưới, thay mọi dòng `cd /d ...` bằng dòng `Set-Location` ở trên khi dùng PowerShell.

### Command Prompt (CMD)

```cmd
cd /d D:\Cac_Cuoc_Thi\HutechGotalent
docker compose -f Smurf/docker-compose.yml -f docs/engineering/compose.local.yaml up -d
docker compose -f Smurf/docker-compose.yml -f docs/engineering/compose.local.yaml ps -a
start "" "http://localhost:3000"
```

Nếu trình duyệt mở trước khi web sẵn sàng, chờ vài giây rồi nhấn **F5**. Cấu hình demo dùng cả hai tệp Compose để kết nối MQTT nội bộ và Ollama trên máy Windows. Tên thư mục và container vẫn dùng `Smurf`.

## Khởi động sau khi bật máy

**1. Mở Docker Desktop và kiểm tra Docker Engine.**

```cmd
docker desktop start
docker info
```

Nếu CMD chưa nhận lệnh `docker desktop start`, mở Docker Desktop từ Start Menu. Chờ đến khi `docker info` hiện được phần `Server`.

**2. Kiểm tra Ollama nếu cần dùng trợ lý AI.**

```cmd
ollama list
```

Nếu danh sách có `qwen2.5:7b`, chuyển sang bước 3. Nếu không kết nối được Ollama, mở **một cửa sổ CMD khác**, chạy lệnh sau và giữ cửa sổ đó mở.

```cmd
ollama serve
```

Quay lại cửa sổ CMD đầu tiên và chạy lại `ollama list`. Chỉ khi thiếu mô hình mới cần tải về bằng `ollama pull qwen2.5:7b`. Bạn vẫn có thể xem cảm biến khi Ollama chưa chạy.

**3. Chạy khối lệnh [khởi động nhanh](#khởi-động-nhanh-hằng-ngày)** rồi kiểm tra các dịch vụ bên dưới.

## Kiểm tra trước khi demo

```cmd
curl.exe http://localhost:8000/api/v1/health
curl.exe http://localhost:8100/health
curl.exe http://localhost:5000/api/health
curl.exe http://localhost:8000/api/v1/telemetry/latest
```

| Thành phần | Dấu hiệu sẵn sàng |
| --- | --- |
| Docker Compose | 11 dịch vụ đang chạy, không có dịch vụ liên tục khởi động lại |
| Backend | `status` là `OK`, `database` là `READY` |
| Agent Core | `kafka_connected` và `llm_reachable` là `true`, `devices_fresh` đạt `6/6` sau khi nhận đủ mẫu |
| Fuzzy | `status` là `ok` |
| Cảm biến | Sáu thiết bị `ONLINE`, thời điểm đo tiếp tục tăng |

Nếu `llm_reachable` là `false`, kiểm tra `ollama list` và `curl.exe http://localhost:11434/v1/models`. Nếu là `true`, hãy gửi thử một yêu cầu trước khi demo vì phép kiểm tra này chỉ xác nhận Agent Core đọc được danh sách mô hình.

## Địa chỉ thường dùng

- [Mô phỏng IoT](http://localhost:3000/simulation) · [Cách phát tín hiệu và kiểm tra cảnh báo](../testing/demo.md#thử-tín-hiệu-iot-trên-giao-diện)

- [Tổng quan](http://localhost:3000) · [Cảm biến](http://localhost:3000/live-sensors) · [Phân tích AI](http://localhost:3000/ai-insights) · [Kế hoạch và công việc](http://localhost:3000/plans-tasks)
- [Tài liệu API Agent Core](http://localhost:8100/docs) · [Redpanda Console](http://localhost:8088) · [Mô hình Ollama](http://localhost:11434/v1/models)

## Xem nhật ký và dữ liệu trực tiếp

Chọn **một lệnh** tương ứng với dịch vụ cần kiểm tra. Nhấn **Ctrl + C** để thoát chế độ theo dõi.

```cmd
docker logs --tail 50 -f smurf-simulator
docker logs --tail 50 -f smurf-stream-engine
docker logs --tail 50 -f smurf-web-backend
docker logs --tail 50 -f smurf-web-frontend
docker logs --tail 50 -f smurf-agent-core
docker logs --tail 50 -f smurf-fuzzy-agent
docker logs --tail 50 -f smurf-ai-agent
docker logs --tail 50 -f smurf-database-saver
docker exec -it smurf-redpanda rpk topic consume topic_raw -o end
```

## Build lại sau khi sửa mã nguồn

Để build lại toàn bộ dự án, chạy hai dòng sau.

```cmd
cd /d D:\Cac_Cuoc_Thi\HutechGotalent
docker compose -f Smurf/docker-compose.yml -f docs/engineering/compose.local.yaml up -d --build
```

Nếu chỉ sửa một dịch vụ và các dịch vụ phụ thuộc đang chạy, từ thư mục gốc dự án chọn **một** trong ba lệnh sau theo thứ tự frontend, backend, Agent Core.

```cmd
docker compose -f Smurf/docker-compose.yml -f docs/engineering/compose.local.yaml up -d --build --no-deps web-frontend
docker compose -f Smurf/docker-compose.yml -f docs/engineering/compose.local.yaml up -d --build --no-deps web-backend
docker compose -f Smurf/docker-compose.yml -f docs/engineering/compose.local.yaml up -d --build --no-deps agent-core
```

## Dừng dự án sau khi sử dụng

```cmd
cd /d D:\Cac_Cuoc_Thi\HutechGotalent
docker compose -f Smurf/docker-compose.yml -f docs/engineering/compose.local.yaml stop
```

Nếu không còn ứng dụng nào dùng Qwen, chạy `ollama stop qwen2.5:7b` để giải phóng bộ nhớ. Lần sau dùng lại khối lệnh đầu trang.
