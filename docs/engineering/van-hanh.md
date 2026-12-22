# Vận hành SMURF trên máy demo

Chạy PowerShell tại gốc kho mã. Dùng Docker Desktop ở chế độ Linux containers và bản Compose hỗ trợ `!reset`. File [Compose SMURF](../../Smurf/docker-compose.yml) mô tả hệ thống nông nghiệp. File Compose ở gốc phục vụ hệ thống baseline riêng.

```powershell
docker info
$compose = @('-f','Smurf/docker-compose.yml','-f','docs/engineering/compose.local.yaml')
docker compose @compose config --quiet
docker compose @compose up --build -d
docker compose @compose ps
```

[Cấu hình nội bộ](compose.local.yaml) đưa simulator và stream-engine về cùng Mosquitto trong mạng Compose, sử dụng MQTT TCP cổng 1883. Broker cho phép các container trong mạng kết nối ẩn danh, bỏ ánh xạ cổng MQTT ra máy chủ. Cấu hình này đặt trống các khóa Gemini nêu trong Compose và chọn Ollama trên máy chủ tại `http://host.docker.internal:11434/v1` với `qwen2.5:7b`.

Kiểm tra bằng `ollama list` trên Windows và `Invoke-RestMethod http://localhost:8100/health`. Trường `llm_reachable` kiểm tra khả năng liệt kê mô hình. Cần thử thêm một yêu cầu để xác nhận mô hình sinh được câu trả lời. Khi dùng máy khác, có thể đặt `$env:LOCAL_LLM_BASE_URL` và `$env:LOCAL_LLM_MODEL` trước khi chạy `docker compose @compose up -d --no-deps agent-core`. Chạy Compose chỉ với tệp gốc của Smurf sẽ dùng cổng 1234.

Repo nguồn có tệp môi trường được Git theo dõi và thông tin đăng nhập đặt sẵn trong Compose. Chủ tài khoản nên thu hồi, thay mới thông tin đã lộ trước khi sử dụng dịch vụ thật. Tránh đưa toàn bộ kết quả `docker compose config` vào hồ sơ công khai.

## Kiểm tra từng lớp

```powershell
docker compose @compose logs --tail 30 simulator mosquitto stream-engine
Invoke-RestMethod http://localhost:8000/api/v1/health
Invoke-RestMethod http://localhost:8000/api/v1/devices
Invoke-RestMethod http://localhost:8000/api/v1/telemetry/latest
Invoke-RestMethod http://localhost:8000/api/v1/alerts
```

| Dấu hiệu | Nơi cần kiểm tra |
| --- | --- |
| Docker báo thiếu dockerDesktopLinuxEngine | Mở Docker Desktop, chờ engine chạy rồi thử lại docker info |
| Giao diện trống | Kiểm tra bản tin simulator, log stream-engine, topic_raw trên Redpanda Console cổng 8088 và API latest |
| Có mẫu thô nhưng chưa có cảnh báo | Kiểm tra topic_p, topic_h, độ dài cửa sổ thời gian, điều kiện kích hoạt và log dịch vụ AI |
| API có dữ liệu nhưng web đứng | Xem kết nối WebSocket ở trình duyệt và log web-backend, web-frontend |

Dừng sau buổi thử bằng `docker compose @compose down`. Ghi kết quả theo [kịch bản demo](../testing/demo.md).
