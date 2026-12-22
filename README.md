# SMURF Platform

SMURF là nền tảng IoT và AI đa tác tử cho nông nghiệp thông minh, phát triển cho Track B của SEAL Hackathon Summer 2026. Bảng điều khiển theo dõi dữ liệu cảm biến, cảnh báo và dự báo theo thời gian thực.

## Luồng dữ liệu

Bộ mô phỏng gửi dữ liệu qua MQTT. Dịch vụ xử lý luồng chuẩn hóa và tổng hợp dữ liệu rồi phát sự kiện qua Redpanda. Các dịch vụ AI xử lý sự kiện để tạo dự báo, cảnh báo và tác vụ. Dịch vụ lưu trữ ghi dữ liệu lịch sử vào SQLite. NestJS cung cấp API và WebSocket cho bảng điều khiển Next.js.

## Chạy thử trên máy

Khởi động Docker với Compose v2, sau đó chạy các lệnh sau từ thư mục gốc của kho mã. Tệp cấu hình bổ sung kết nối bộ mô phỏng và dịch vụ nhận dữ liệu với broker MQTT cục bộ.

```sh
docker compose -f Smurf/docker-compose.yml -f docs/engineering/compose.local.yaml up --build -d
docker compose -f Smurf/docker-compose.yml -f docs/engineering/compose.local.yaml ps
```

| Thành phần | Địa chỉ |
| --- | --- |
| Bảng điều khiển Next.js | http://localhost:3000 |
| API NestJS | http://localhost:8000 |
| Redpanda Console | http://localhost:8088 |
| API Agent Core | http://localhost:8100 |

Dùng lệnh sau để dừng các dịch vụ.

```sh
docker compose -f Smurf/docker-compose.yml -f docs/engineering/compose.local.yaml down
```

## Tài liệu

Xem [mục lục tài liệu SMURF](docs/README.md) để tìm hướng dẫn kỹ thuật và vận hành.
