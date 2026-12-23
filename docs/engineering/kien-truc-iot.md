# AgriMind · Kiến trúc từ cảm biến đến màn hình

> Với yêu cầu mới về nhiều chủ sở hữu và nhịp 1 giây, xem [kế hoạch triển khai cho Gemini](iot-da-nguoi-dung/README.md). Tài liệu dưới đây mô tả mốc ban đầu của bản demo.

Rà soát ngày 23/12/2026, mã nguồn `990bd78`. Phần hiện trạng áp dụng khi chạy [Compose gốc](../../Smurf/docker-compose.yml) cùng [cấu hình local](compose.local.yaml). Các phần đề xuất chưa được triển khai.

**Quyết định đề xuất** — Giữ MQTT, Redpanda, Python, NestJS và Next.js cho bản dự thi. Ưu tiên để một cảm biến mới được nhận diện đúng khu, dùng đúng hồ sơ cây và tạo được cảnh báo xuyên suốt. Chưa có số liệu cho thấy cần thay broker hay tăng số dịch vụ.

## 1. Luồng thực tế

Ví dụ người dùng bấm mô phỏng bão. Next.js chuyển lệnh cho simulator. Simulator phát các số đo mưa, gió qua MQTT. Bridge chuyển số đo vào Redpanda. Từ đây backend có thể hiển thị số đo ngay, trong khi Python kiểm tra chuỗi mẫu và tính thống kê riêng. Cảnh báo quay lại backend qua một luồng riêng.

```mermaid
flowchart LR
    UI["Trình duyệt"] -->|"/api/simulation"| Next["Next.js"]
    Next -->|"HTTP nội bộ"| Sim["Simulator"]
    Sim -->|"MQTT TCP 1883"| MQ["Mosquitto"]
    MQ --> Bridge["MQTT bridge · Python"]
    Bridge --> Raw[("Redpanda · topic_raw")]
    HTTP["Thiết bị HTTP hoặc trình thử"] -->|"POST /api/v1/iot/ingest hoặc thử trên web"| In["NestJS · IoT"]
    In --> Raw
    In -. "Nếu publish lỗi, chỉ cập nhật trực tiếp luồng live" .-> API
    Raw --> API["NestJS · API và WebSocket"]
    Raw --> Saver["Database saver"]
    Saver --> DB[("SQLite")]
    DB --> API
    Raw --> Engine["Python · xử lý luồng"]
    Engine --> Results["Redpanda · topic_p, topic_h, topic_alerts"]
    Results --> API
    Raw --> Agent["Agent Core"]
    API -->|"WebSocket /ws và REST /api/v1/*"| UI
```

Sơ đồ rút gọn theo luồng giám sát. Hai ô NestJS cùng thuộc `web-backend`. MQTT bridge và bộ xử lý luồng cùng nằm trong `stream-engine`. Redpanda cung cấp giao diện Kafka. Các nhánh dự báo, diễn đàn và hỏi đáp được lược bớt.

| Nhu cầu | Đường đi và giới hạn hiện tại |
| --- | --- |
| Nhận số đo từ simulator | MQTT qua Mosquitto nội bộ, topic `hackathon/smurf/test/telemetry`. Bản local không mở cổng 1883 ra máy chủ. |
| Nhận số đo qua HTTP | NestJS ánh xạ trường rồi gửi vào cùng `topic_raw`. Cổng 8000 chỉ gắn với `127.0.0.1` trên máy chạy Docker. |
| Hiển thị số đo mới nhất | Backend đọc trực tiếp `topic_raw` và gửi `TELEMETRY_RAW` qua WebSocket. Frontend cũng gọi `/telemetry/latest` mỗi 5 giây. |
| Phát hiện tín hiệu nhanh | Nhánh mô phỏng kiểm tra 3 mẫu cùng loại liên tiếp, khoảng cách tối đa 4 giây mỗi cặp. Điều kiện phụ thuộc tên thiết bị và `simulation_id`. |
| Xem xu hướng | Cửa sổ cố định 1 phút và 1 giờ theo thiết bị. Cửa sổ trượt 10 phút tính lại mỗi 60 giây theo thời gian sự kiện, đang gộp toàn trại. |

**Thiết bị ngoài máy tính** — ESP32 cùng Wi-Fi chưa thể dùng địa chỉ `localhost` của máy tính. Trên ESP32, địa chỉ đó chỉ chính ESP32. WSS 443 trong sơ đồ ban đầu là một lựa chọn kết nối broker từ xa. Cấu hình local đang dùng MQTT TCP nội bộ và HTTP cục bộ.

**Quan sát lúc chạy** — 11 container AgriMind đang hoạt động. Từ 15:59:06 đến 15:59:21, vị trí cuối của phân vùng 0 trên `topic_raw` tăng từ 78.657 lên 78.705. Chênh lệch 48 trong khoảng 15 giây phù hợp với tải demo. Cuối lần đo, backend và bộ lưu trữ có độ trễ theo số bản ghi là 0, stream engine và Agent Core là 6. Mẫu ngắn này chưa đo được công suất tối đa hay độ trễ đến màn hình.

## 2. Ba phép thử đã chạy

Chạy trực tiếp các hàm Python trong container bằng dữ liệu tạm trong bộ nhớ. Không phát bản tin vào hệ thống đang chạy. Kết quả chỉ kiểm chứng các hàm tương ứng.

| Dữ liệu thử | Kết quả quan sát | Ý nghĩa |
| --- | --- | --- |
| Mưa 35 mm/h, gió 18 m/s tại giây 100, 102, 104 | `WEATHER_01` kèm mã mô phỏng phát `STORM` ở mẫu 3. Bỏ mã mô phỏng hoặc đổi tên thành `WX_B` thì không phát. | Bấm nút bão thành công chưa chứng minh trạm thời tiết thật được hỗ trợ bởi quy tắc nhanh. |
| Hồ sơ mẫu đặt độ ẩm đất 45–65%, đưa vào mẫu 30% | `crop_alerts` cảnh báo với `SOIL_01` và trả danh sách rỗng với `SOIL_B`. | Đăng ký thiết bị và xem được số đo chưa bảo đảm thiết bị tham gia đánh giá cây. |
| Độ ẩm đất khu A 30%, khu B 70% trong cùng cửa sổ | `SLIDING_10M` trả một bản ghi `device` có trung bình 50% và xu hướng +40. | Trung bình che khuất khác biệt. Xu hướng có thể do hai cảm biến khác nhau, dù mỗi cảm biến chỉ có một mẫu. |

Các ngưỡng trên là dữ liệu thử phần mềm. Để đưa vào canh tác cần kiểm chứng theo cây, giai đoạn và loại cảm biến.

**Bộ kiểm thử có sẵn** — 3/4 bài kiểm thử stream engine đạt khi dùng hồ sơ đang chạy. [test_telemetry.py dòng 42](../../Smurf/services/ingestion-stream-engine/test_telemetry.py#L42) truy cập cảnh báo đầu tiên trong khi danh sách rỗng. Mẫu thử ngày 22/12 có trước thời điểm cập nhật hồ sơ, nên bị bỏ qua khi xét ngưỡng cây. Khi bỏ `CROP_DIR` riêng trong tiến trình kiểm thử, cả 4/4 đạt theo quy tắc mặc định. Cần dùng hồ sơ thử cố định và tách ba trường hợp có hồ sơ, không có hồ sơ và mẫu cũ hơn hồ sơ. Giữ nguyên cấu hình vận hành.

## 3. Kiến trúc đề xuất

```mermaid
flowchart TD
    A["Cảm biến MQTT và simulator"] --> M["Mosquitto + bridge"]
    B["Thiết bị HTTP"] --> H["NestJS IoT"]
    M --> V["Chuẩn hóa và tra cứu thiết bị"]
    H --> V
    R[("Thiết bị, khu, vụ trồng, hồ sơ")] --> V
    V -->|"Bản tin hợp lệ"| K[("Redpanda · topic_raw")]
    V -->|"Thiếu ánh xạ hoặc sai đơn vị"| Q["Nhật ký cần xử lý"]
    K --> L["Số đo mới nhất theo khu"]
    K --> D["Lịch sử chống trùng"]
    K --> P["Quy tắc nhanh và cửa sổ theo khu"]
    R --> P
    P --> E["Cảnh báo và thống kê có bằng chứng"]
    E --> G["API và WebSocket theo quyền truy cập khu"]
    D --> G
    L --> G
    E --> AI["AI giải thích theo đúng khu và vụ trồng"]
    AI --> G
    G --> W["Web · số đo, cảnh báo, giải thích"]
```

**Cách triển khai ít xáo trộn** — Dùng module IoT hiện có của NestJS làm nơi kiểm tra và bổ sung thông tin thiết bị trước khi ghi `topic_raw`. Bridge chuyển bản tin MQTT đến hàm này qua API nội bộ có xác thực. Thiết bị HTTP đi vào cùng hàm. Như vậy chỉ còn một nơi quyết định khu, đơn vị và nguồn dữ liệu. Đổi lại, MQTT phụ thuộc thêm vào NestJS. Cần bộ đệm bền vững và cơ chế gửi lại ở bridge khi API tạm ngừng. Đo độ trễ trước khi chuyển toàn bộ lưu lượng.

### Người dùng sẽ làm gì khi gắn một thiết bị mới?

1. Tạo khu A trồng cà chua và khu B trồng nha đam. Mỗi khu có vụ trồng, giai đoạn, khoảng theo dõi và thời điểm bắt đầu áp dụng.
2. Đăng ký `SOIL_B`, chọn khu B, ánh xạ trường `moisture` thành độ ẩm đất, đơn vị %. Nếu chưa xác định đơn vị, web báo cần cấu hình và chưa kết luận về cây.
3. Gửi thử một mẫu. Màn hình hiển thị nguồn, giờ đo, khu, chỉ số, đơn vị và trạng thái tiếp nhận. Tách dữ liệu thử khỏi dữ liệu thật trong lịch sử, cảnh báo và đầu vào AI.
4. Gửi 30% vào cả hai khu. Theo hồ sơ mẫu trong dự án, khu A có khoảng 45–65% nên báo thấp. Khu B có khoảng 20–40% nên ở trong khoảng. Người dùng mở từng cảnh báo để xem mẫu đo và phiên bản hồ sơ đã áp dụng.

### Các quy ước dữ liệu cần thống nhất

| Nhóm | Quyết định |
| --- | --- |
| Định danh | Dùng `event_id` ổn định qua các lần gửi lại. Có thể tạo từ mã thiết bị duy nhất, mã lần khởi động và số thứ tự mẫu nếu thiết bị hỗ trợ. Mã phát sinh mới cho mỗi lần thử lại sẽ không chống được trùng. |
| Vị trí | Tra `farm_id`, `zone_id`, thiết bị và quyền truy cập từ dữ liệu đăng ký. Phân quyền cùng cách cho REST, WebSocket và AI. Hỗ trợ một trạm thời tiết dùng chung qua danh sách khu liên kết rõ ràng. |
| Dữ liệu đo | Dùng `event_time` và `received_at` có đơn vị thời gian thống nhất. Phân biệt `air_temperature_c` với `soil_temperature_c`. Tách trường đo khỏi siêu dữ liệu số như số thứ tự mẫu. |
| Phân tích | Giữ thứ tự theo thiết bị trên `topic_raw`. Khi tổng hợp theo khu, gom theo trang trại, khu, nguồn thật hoặc thử, chỉ số, đơn vị và phiên bản hồ sơ. Tính xu hướng từng cảm biến trước khi gộp. |
| Thời gian | Kiểm tra đồng hồ lệch trước khi cập nhật mốc đóng cửa sổ. Tách mốc theo luồng phù hợp, quy định cách xử lý thiết bị im lặng và ghi nhận mẫu đến muộn. Hiện một mốc chung trễ 5 giây có thể khiến mẫu hợp lệ của thiết bị khác bị loại khỏi phân tích. |
| Cây trồng | Thay tệp `zone-a.json` dùng chung bằng hồ sơ theo khu và vụ có thời gian hiệu lực. Chọn hồ sơ theo giờ đo. Web, quy tắc và AI cùng đọc thông tin này. Thiếu hồ sơ thì báo chưa cấu hình. |
| Cảnh báo | Chọn quy tắc theo khả năng đo. Mã mô phỏng chỉ để phân biệt nguồn và phiên. Khoảng cách cho phép giữa các mẫu dựa trên chu kỳ gửi đã đăng ký. Gộp cảnh báo lặp cùng sự kiện và lưu lý do, ngưỡng, thời điểm bắt đầu, kết thúc. |

## 4. Thứ tự triển khai và nghiệm thu

| Thứ tự | Thay đổi | Điều kiện hoàn thành |
| --- | --- | --- |
| P0.1 | Thống nhất ý nghĩa phản hồi khi nhận dữ liệu | Hiện NestJS có thể trả `accepted: true` và `kafka_published: false`, đồng thời đẩy lên web. Khi chưa có hàng đợi bền vững, trả lỗi có thể thử lại nếu ghi thất bại. Khi có hàng đợi, chỉ báo đã xếp hàng sau khi ghi bền vững. Không hiển thị thành công dựa riêng vào WebSocket. |
| P0.2 | Chuẩn hóa hai đầu vào và chống trùng | Gửi lại cùng một mẫu qua HTTP và MQTT với cùng `event_id`. Lịch sử và bộ đếm quy tắc chỉ tính một lần. Ngắt kết nối trong môi trường thử, khôi phục và kiểm tra mọi mẫu đã xác nhận. Theo dõi cả kết quả gửi bất đồng bộ của bridge. |
| P0.3 | Hỗ trợ thiết bị mới và tách khu | Chạy lại ba phép thử ở mục 2. `WX_B` đã đăng ký đo mưa và gió phải tạo cảnh báo sau 3 mẫu đúng nhịp, dù không có mã mô phỏng. Hai khu có thống kê riêng. Một mẫu lặp ba lần không tạo bão. |
| P0.4 | Đồng bộ hồ sơ cây, web và AI | Chạy ví dụ 30% ở hai khu. Đổi hồ sơ giữa cửa sổ rồi kiểm tra mẫu cũ vẫn theo phiên bản cũ. Tắt LLM trong môi trường thử, số đo và cảnh báo quy tắc vẫn hoạt động. |
| P1.1 | Kết nối thử phần cứng | Giữ cấu hình demo nội bộ. Tạo cấu hình riêng cho thiết bị thật với một điểm nhận HTTPS có xác thực hoặc broker MQTT có TLS và quyền theo topic. Thử từ một thiết bị ngoài máy Docker đến lịch sử, cảnh báo và trình duyệt. |
| P1.2 | Giảm tải web và kiểm tra khả năng phục hồi | REST lấy trạng thái đầu, WebSocket cập nhật thay đổi. Khi kết nối lại, tải bù theo mốc cuối. Chỉ gọi định kỳ khi mất kết nối hoặc cần đối soát. Kiểm tra hai tài khoản ở hai khu, khởi động lại backend và mở lại lịch sử cảnh báo. |
| P2 | Đo tải trước khi mở rộng | Đo các mức 6, 60, 600 thiết bị với cùng chu kỳ 2 giây trong môi trường thử. Báo cáo độ trễ p95 từ lúc nhận đến lúc hiển thị, độ trễ sau mẫu xác nhận thứ ba, lượng tồn, mẫu trùng, mẫu mất, CPU, RAM và tốc độ tăng dung lượng. |

**Chuyển đổi an toàn** — Giữ dữ liệu mẫu và các tên trường cũ qua lớp tương thích cho đến khi kiểm tra xong các dịch vụ đọc `topic_raw`, `topic_p` và `topic_h`. Chạy bộ tính mới ở luồng thử riêng, đối chiếu kết quả, chỉ bật một nguồn cảnh báo chính. Chưa cần chuyển SQLite sang hệ quản trị khác khi chưa đo tắc nghẽn ghi hoặc có yêu cầu triển khai nhiều máy.

## 5. Nơi đối chiếu trong mã nguồn

| Thành phần | Tệp |
| --- | --- |
| Điều khiển mô phỏng và kết nối web | [route.ts](../../Smurf/services/web-frontend/src/app/api/simulation/route.ts), [api.ts](../../Smurf/services/web-frontend/src/app/lib/api.ts), [useTelemetry.ts](../../Smurf/services/web-frontend/src/app/hooks/useTelemetry.ts) |
| Đầu vào HTTP và trạng thái gửi | [iot.controller.ts](../../Smurf/services/web-backend/src/modules/iot/iot.controller.ts#L41), [iot.service.ts](../../Smurf/services/web-backend/src/modules/iot/iot.service.ts#L441), [kafka.service.ts](../../Smurf/services/web-backend/src/modules/kafka/kafka.service.ts#L484) |
| MQTT và xử lý dữ liệu | [mqtt_bridge.py](../../Smurf/services/ingestion-stream-engine/src/mqtt_bridge.py#L50), [processor.py](../../Smurf/services/ingestion-stream-engine/src/processor.py#L60), [signals.py](../../Smurf/services/ingestion-stream-engine/src/signals.py#L28) |
| Cửa sổ và thống kê | [windowing.py](../../Smurf/services/ingestion-stream-engine/src/windowing.py#L79), [watermark.py](../../Smurf/services/ingestion-stream-engine/src/watermark.py#L21), [aggregators.py](../../Smurf/services/ingestion-stream-engine/src/aggregators.py#L17) |
| Hồ sơ và công cụ AI | [crops.ts phía máy chủ](../../Smurf/services/web-backend/src/crops.ts), [crops.ts phía web](../../Smurf/services/web-frontend/src/app/lib/crops.ts#L97), [agronomy.py](../../Smurf/services/agent-core/agent_core/tools/agronomy.py) |
| Phát sự kiện và lưu trữ | [events.gateway.ts](../../Smurf/services/web-backend/src/modules/websocket/events.gateway.ts#L35), [db.py](../../Smurf/services/database-saver/db.py) |
