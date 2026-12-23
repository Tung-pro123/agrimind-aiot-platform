# AgriMind · Bàn giao Gemini triển khai IoT nhiều người dùng ở 1 Hz

> **Đợt tiếp theo** — [Giao Gemini xử lý PR18–PR22](06-ke-hoach-gemini-sau-pr17.md). Các ca R01–R06 của [đợt PR11–PR17](05-ke-hoach-sua-loi-gemini.md) đã qua kiểm tra lại tại `71d96eb`. Cần mở lại T09 cho trường hợp lỗi checkpoint và nhiều phân vùng, đồng thời kiểm tra mã sự kiện ở T06–T08.

Ngày 23/12/2026 · Mốc tham chiếu `990bd78` · Dự án `Tung-pro123/agrimind-aiot-platform`. Đây là đặc tả và kế hoạch triển khai. Các tiêu chí bên dưới chưa phải kết quả chạy tải hay chứng nhận an toàn.

**Mục tiêu đầu tiên** — Hai người dùng độc lập cùng đăng ký thiết bị tên “Độ ẩm 01”, mỗi thiết bị gửi một mẫu mỗi giây. A thấy 30%, B thấy 70%. Đồ thị, lịch sử, cảnh báo và câu trả lời AI của mỗi người đều dùng đúng dữ liệu của người đó. Khách chưa đăng nhập không nhận được dữ liệu riêng. Khi tắt LLM, số đo và cảnh báo quy tắc vẫn cập nhật.

| Đọc theo thứ tự | Kết quả cần lấy |
| --- | --- |
| [1. Kiến trúc và hợp đồng dữ liệu](01-kien-truc.md) | Ai được xem gì, dữ liệu đi đâu, ghi nhận và gửi lại thế nào |
| [2. Kết nối thiết bị trên web](02-ket-noi.md) | Các bước, API, thông số, mẫu bản tin, trạng thái và lỗi cho người dùng |
| [3. Danh sách việc và thứ tự triển khai](03-cong-viec.md) | Tệp liên quan, tình trạng, phụ thuộc, công việc theo PR, chuyển dữ liệu và quay lui |
| [4. Nghiệm thu và đo tải](04-nghiem-thu.md) | Dữ liệu A/B, các ca kiểm thử, ngưỡng tải, cách tính và bằng chứng phải nộp |
| [Đánh giá bản cũ](../kien-truc-iot.md) | Luồng hiện tại và ba phép thử tách biệt của bộ xử lý Python |

## Quyết định cần thống nhất

- Mặc định mỗi tài khoản có một không gian dữ liệu riêng (`tenant`). Mỗi không gian có nhiều trang trại, mỗi trại có nhiều khu. Bản đầu chỉ chủ sở hữu xem dữ liệu riêng. Quyền chia sẻ cho thành viên là tính năng sau, phải được cấp rõ ràng.
- Hạ tầng dùng chung, dữ liệu phân tách theo không gian từ lúc tiếp nhận đến lúc trả kết quả. Giữ Next.js, NestJS, Mosquitto, Redpanda và Python. Mỗi người không cần một broker, topic Kafka, container hay AI riêng.
- Giữ demo độc lập. Đưa PostgreSQL vào bản nhiều người dùng để quản lý quyền, ghi nhận bền vững và hỗ trợ chính sách theo hàng. Đây là đề xuất mới so với phương án giữ SQLite cho demo một người. Đo chi phí ghi trước khi mở rộng.
- 1 Hz nghĩa là một bản tin mỗi giây mỗi thiết bị, có thể chứa nhiều chỉ số cùng lượt đo. Web cập nhật theo giây, quy tắc xử lý từng mẫu, mô hình sinh văn bản chỉ chạy khi cần. Thiết bị chậm hơn được hiển thị đúng nhịp thực tế.
- Thứ tự phát hành đề xuất là HTTPS trên môi trường thử trước, MQTT qua TLS tiếp theo. Chỉ mở chức năng đã kiểm chứng. Mốc đầu 100 thiết bị và 50 trình duyệt đồng thời là giả định để thiết kế bài đo. 1.000 thiết bị là mốc khảo sát mở rộng.

## Đoạn giao việc có thể dán cho Gemini

> Làm trên repo AgriMind hiện tại. Đọc đủ bốn tệp liên kết trong docs/engineering/iot-da-nguoi-dung/README.md. So lại HEAD và tình trạng thực tế trước khi sửa. Giữ nguyên thay đổi của người khác. Thực hiện theo PR00 đến PR10 trong 03-cong-viec.md, mỗi đợt nhỏ phải có kiểm thử và bằng chứng. Bắt đầu bằng PR00, PR01 rồi hoàn thành luồng HTTPS từ thiết bị đến màn hình của hai chủ sở hữu trước khi mở rộng MQTT và AI. Các endpoint, tên topic và ngưỡng trong tài liệu là thiết kế đích. Tái sử dụng thành phần sẵn có nếu giữ được hợp đồng. Mọi chức năng chưa tách được quyền phải được tắt ở chế độ nhiều người dùng, kể cả endpoint cũ. Chỉ dùng dữ liệu giả trong môi trường thử cô lập, không dùng khóa thật, không xóa dữ liệu cũ, không tự mở dịch vụ ra Internet. Mỗi lần bàn giao ghi tệp sửa, migration, lệnh chạy, kết quả từng mã kiểm thử, phần chưa làm, cách quay lui và bước tiếp. Nếu chưa có phần cứng hay chưa đo đủ tải, đánh dấu chưa kiểm chứng. Chỉ báo hoàn thành trong phạm vi đã qua nghiệm thu.

## Trạng thái cập nhật (23/12/2026 · Sau đợt PR18–PR22)

Xem báo cáo bằng chứng chi tiết tại [Hồ sơ nghiệm thu v2](../../testing/iot-v2/bao-cao-nghiem-thu.md), [Kế hoạch PR18–PR22](06-ke-hoach-gemini-sau-pr17.md), [Kế hoạch PR11–PR17](05-ke-hoach-sua-loi-gemini.md) và [Manifest quyền](manifest-quyen.md).

- [x] G0 · Có kiểm thử nền (`T00` đạt 12/12 Node, 18/18 Python), dữ liệu giả có seed, `compose.v2-test.yaml` cô lập và danh mục các luồng riêng tư (`manifest-quyen.md`).
- [x] G1 · Cách ly đa người dùng PostgreSQL 16 + RLS (`NOBYPASSRLS`) và đầu cuối cho hai người (`T01–T04`, `T07`, `T08`, `T10`, `T13`, PR15 đổi thiết bị nhanh / reconnect / suy giảm trạng thái); đã xác minh thêm **TLS 1.3 HTTPS/WSS** trên CA thử cục bộ (`PR22`, chưa phải chứng chỉ Internet công khai).
- [x] G2 · Đã đóng `R03` (PR13) và `R10` (PR19 — `event_id` UUID v4 duy nhất, giao dịch 1:1 `ingest_receipts`/`outbox` không mất hàng chờ khi trùng nguồn `test`/`live` hoặc trùng 8 ký tự đầu UUID). *(Phần cứng ESP32 vật lý thật `T16` vẫn thuộc G5 — chưa chạy.)*
- [x] G3 · Đã đóng `R01, R02, R04, R05, R06` (PR11–12), `R07, R08, R09` (PR18 — tách engine theo phân vùng, lan truyền lỗi DB đọc/ghi checkpoint, rebalance 2 phân vùng / 2 worker sống 60/60) và `T17` (PR16 + PR21 — xác minh riêng **Ollama `qwen2.5:7b` thật** cách ly A/B, timeout fallback và tạm dừng `agent-core-v2`, giữ `fuzzy-agent`/`ai-agent` tắt).
- [ ] G4 · *Đang hoàn thiện*: Đã đạt `T08`, `T09` (PR18), `T15` (**2 gateway sống** `18000` & `18001` đồng bộ thu hồi quyền qua PG `LISTEN/NOTIFY` + `FOR UPDATE SKIP LOCKED` outbox), `T19`, `T20` (`pg_dump` 13,7 MB → khôi phục DB sạch → kiểm tra RLS → **tiếp tục nạp `stream_checkpoints` v2 tính cửa sổ 60/60 & ghi biên nhận/outbox mới** + đếm thử lưu giữ không xóa), và đo tải đơn điệu chặt `STRICT_ACCEPTANCE=1` ở **100 thiết bị 15s** (cả hai thứ tự A-trước & B-trước đạt 100% đầy đủ, server persist p95 `89–180 ms` ≤ 500 ms, HTTP RTT p95 `202–313 ms`, WS p95 `194–279 ms`, cảnh báo `137–233 ms`, giảm dung lượng checkpoint **83,5%**). **Chưa chạy**: giữ tải 30 phút / 8 giờ với 50 trình duyệt thật.
- [ ] G5 · *Chưa kiểm chứng*: Chưa thử trên thiết bị ESP32 vật lý thật (`T16`), chưa khảo sát 1.000 thiết bị, chưa triển khai chứng chỉ TLS tên miền công khai Internet, và chưa bật tự xóa dữ liệu theo chính sách lưu giữ.

Phạm vi là dữ liệu riêng của người dùng, thiết bị, web, xử lý luồng, AI và hạ tầng liên quan. Đây là rà soát thiết kế và yêu cầu phòng vệ. Chưa kiểm thử xâm nhập, chưa xác minh toàn bộ đường truy cập lúc chạy, chưa chứng minh khả năng chịu tải. Không suy diễn một mục cần kiểm tra thành sự cố rò rỉ đã xảy ra.
