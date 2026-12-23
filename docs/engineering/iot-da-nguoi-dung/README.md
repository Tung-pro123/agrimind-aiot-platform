# AgriMind · Bàn giao Gemini triển khai IoT nhiều người dùng ở 1 Hz

> **Kết quả bàn giao PR28–PR32 · 23/12/2026** · [Kế hoạch PR28–PR32](08-ke-hoach-gemini-sau-pr27.md) · [Hướng dẫn thực hành & Demo 2 tài khoản](09-huong-dan-thuc-hanh-va-demo.md) · [Hồ sơ nghiệm thu v2](../../testing/iot-v2/bao-cao-nghiem-thu.md). Đã đóng lỗi đếm trùng phát lại sau 65 phiên / 2.049 khoảng rời (`review_after_pr27.py` **10/10**, checkpoint **v4**), đo chính xác DOM theo ID (`100%` giải trình, `0` chưa giải thích) và **30 chu kỳ cảnh báo xen kẽ A/B tới Chrome DOM** (mọi p95 ≤ 340 ms), đồng bộ đơn điệu timeout & hủy AI tới tận socket Ollama (`90s < 105s < 115s`, chạy lại Ollama thật `qwen2.5:7b`), chạy Mốc 1 đủ 3 thứ tự (36.000 mẫu), công cụ nhiều trình duyệt thật (`4` phiên đạt, đo ngưỡng RAM máy khách tại `10` phiên), restart sống & khôi phục DB `178,5 MB`, cùng diễn tập **Python HTTPS-TLS / MQTT-TLS ngắt mạng 30s** và demo 2 tài khoản có ảnh đã che bí mật. Các mục còn mở trung thực gồm: **ESP32 phần cứng thật (`T16`)**, **50 trình duyệt Chrome thật / 30 phút / 8 giờ** (thiếu RAM/đĩa trên laptop), TLS tên miền công khai và auto-purge.

> **Rà soát bổ sung sau PR27 (lịch sử trước PR28)** · [Bài đối chứng và kết quả](../../testing/iot-v2/ra-soat-sau-pr27.md).

> **Kết quả bàn giao PR23–PR27 · 23/12/2026** · [Kết quả từng phần](07-ke-hoach-gemini-sau-pr22.md) và [Hồ sơ nghiệm thu v2](../../testing/iot-v2/bao-cao-nghiem-thu.md). Các ca gốc R11–R14 đạt. Đã thử Ollama từ Chrome, đối soát 250.000 sự kiện giả lập, chạy tải 100 thiết bị mô phỏng trong 120 giây với 50 kết nối WS và một trang Chrome, kiểm tra khôi phục DB sau PR24. Các mục còn mở gồm T16 với ESP32 thật, tải 30 phút và 8 giờ với 50 phiên trình duyệt, TLS công khai và xóa tự động.

Ngày 23/12/2026 · Mốc tham chiếu `990bd78` · Dự án `Tung-pro123/agrimind-aiot-platform`. Đây là đặc tả và kế hoạch triển khai. Các tiêu chí bên dưới chưa phải kết quả chạy tải hay chứng nhận an toàn.

**Mục tiêu đầu tiên** — Hai người dùng độc lập cùng đăng ký thiết bị tên “Độ ẩm 01”, mỗi thiết bị gửi một mẫu mỗi giây. A thấy 30%, B thấy 70%. Đồ thị, lịch sử, cảnh báo và câu trả lời AI của mỗi người đều dùng đúng dữ liệu của người đó. Khách chưa đăng nhập không nhận được dữ liệu riêng. Khi tắt LLM, số đo và cảnh báo quy tắc vẫn cập nhật.

| Đọc theo thứ tự | Kết quả cần lấy |
| --- | --- |
| [1. Kiến trúc và hợp đồng dữ liệu](01-kien-truc.md) | Ai được xem gì, dữ liệu đi đâu, ghi nhận và gửi lại thế nào |
| [2. Kết nối thiết bị trên web](02-ket-noi.md) | Các bước, API, thông số, mẫu bản tin, trạng thái và lỗi cho người dùng |
| [3. Danh sách việc và thứ tự triển khai](03-cong-viec.md) | Tệp liên quan, tình trạng, phụ thuộc, công việc theo PR, chuyển dữ liệu và quay lui |
| [4. Nghiệm thu và đo tải](04-nghiem-thu.md) | Dữ liệu A/B, các ca kiểm thử, ngưỡng tải, cách tính và bằng chứng phải nộp |
| [9. Hướng dẫn thực hành & Demo 2 tài khoản](09-huong-dan-thuc-hanh-va-demo.md) | Thao tác từng nút cho người mới, diễn tập Python HTTPS/MQTT-TLS, danh mục ESP32 & ảnh đã che bí mật |
| [Đánh giá bản cũ](../kien-truc-iot.md) | Luồng hiện tại và ba phép thử tách biệt của bộ xử lý Python |

## Quyết định cần thống nhất

- Mặc định mỗi tài khoản có một không gian dữ liệu riêng (`tenant`). Mỗi không gian có nhiều trang trại, mỗi trại có nhiều khu. Bản đầu chỉ chủ sở hữu xem dữ liệu riêng. Quyền chia sẻ cho thành viên là tính năng sau, phải được cấp rõ ràng.
- Hạ tầng dùng chung, dữ liệu phân tách theo không gian từ lúc tiếp nhận đến lúc trả kết quả. Giữ Next.js, NestJS, Mosquitto, Redpanda và Python. Mỗi người không cần một broker, topic Kafka, container hay AI riêng.
- Giữ demo độc lập. Đưa PostgreSQL vào bản nhiều người dùng để quản lý quyền, ghi nhận bền vững và hỗ trợ chính sách theo hàng. Đây là đề xuất mới so với phương án giữ SQLite cho demo một người. Đo chi phí ghi trước khi mở rộng.
- 1 Hz nghĩa là một bản tin mỗi giây mỗi thiết bị, có thể chứa nhiều chỉ số cùng lượt đo. Web cập nhật theo giây, quy tắc xử lý từng mẫu, mô hình sinh văn bản chỉ chạy khi cần. Thiết bị chậm hơn được hiển thị đúng nhịp thực tế.
- Thứ tự phát hành đề xuất là HTTPS trên môi trường thử trước, MQTT qua TLS tiếp theo. Chỉ mở chức năng đã kiểm chứng. Mốc đầu 100 thiết bị và 50 trình duyệt đồng thời là giả định để thiết kế bài đo. 1.000 thiết bị là mốc khảo sát mở rộng.

## Đoạn giao việc có thể dán cho Gemini

> Làm trên repo AgriMind hiện tại. Đọc đủ bốn tệp liên kết trong docs/engineering/iot-da-nguoi-dung/README.md. So lại HEAD và tình trạng thực tế trước khi sửa. Giữ nguyên thay đổi của người khác. Thực hiện theo PR00 đến PR10 trong 03-cong-viec.md, mỗi đợt nhỏ phải có kiểm thử và bằng chứng. Bắt đầu bằng PR00, PR01 rồi hoàn thành luồng HTTPS từ thiết bị đến màn hình của hai chủ sở hữu trước khi mở rộng MQTT và AI. Các endpoint, tên topic và ngưỡng trong tài liệu là thiết kế đích. Tái sử dụng thành phần sẵn có nếu giữ được hợp đồng. Mọi chức năng chưa tách được quyền phải được tắt ở chế độ nhiều người dùng, kể cả endpoint cũ. Chỉ dùng dữ liệu giả trong môi trường thử cô lập, không dùng khóa thật, không xóa dữ liệu cũ, không tự mở dịch vụ ra Internet. Mỗi lần bàn giao ghi tệp sửa, migration, lệnh chạy, kết quả từng mã kiểm thử, phần chưa làm, cách quay lui và bước tiếp. Nếu chưa có phần cứng hay chưa đo đủ tải, đánh dấu chưa kiểm chứng. Chỉ báo hoàn thành trong phạm vi đã qua nghiệm thu.

## Trạng thái cập nhật (23/12/2026 · Sau đợt PR28–PR32)

Xem báo cáo bằng chứng chi tiết tại [Hồ sơ nghiệm thu v2](../../testing/iot-v2/bao-cao-nghiem-thu.md), [Kế hoạch PR28–PR32](08-ke-hoach-gemini-sau-pr27.md), [Hướng dẫn thực hành & Demo](09-huong-dan-thuc-hanh-va-demo.md), [Kế hoạch PR23–PR27](07-ke-hoach-gemini-sau-pr22.md), [Kế hoạch PR18–PR22](06-ke-hoach-gemini-sau-pr17.md), [Kế hoạch PR11–PR17](05-ke-hoach-sua-loi-gemini.md) và [Manifest quyền](manifest-quyen.md).

- [x] G0 · Có kiểm thử nền (`T00` đạt 12/12 Node, **35/35** Python Stream Engine, **225** Agent-Core pytest), dữ liệu giả có seed, `compose.v2-test.yaml` cô lập và danh mục các luồng riêng tư (`manifest-quyen.md`).
- [x] G1 · Cách ly đa người dùng PostgreSQL 16 + RLS (`NOBYPASSRLS`) và đầu cuối cho hai người (`T01–T04`, `T07`, `T08`, `T10`, `T13`, PR15, PR29 đo DOM theo ID chính xác & 30 chu kỳ cảnh báo xen kẽ tới Chrome DOM); đã xác minh **TLS 1.3 HTTPS/WSS** & **MQTT-TLS** trên CA thử cục bộ (tách riêng với Internet công khai).
- [x] G2 · Đã đóng `R03` (PR13), `R10` (PR19) và hoàn thành diễn tập **Client Python HTTPS-TLS & MQTT-TLS** ngắt mạng 30s, đệm cục bộ 30 mẫu, gửi bù `36/36` khớp PG, reboot, xoay khóa, tạm dừng & phân biệt cũ/mới (PR32). *(Phần cứng ESP32 vật lý thật `T16` vẫn thuộc G5 — chưa kiểm chứng.)*
- [x] G3 · Đã đóng toàn bộ **`R01–R14` + `review_after_pr27.py` (10/10, PR28 checkpoint v4)** và **`T17` đầu cuối từ trình duyệt Chrome Dashboard → NestJS → Agent Core → Ollama `qwen2.5:7b` → Dashboard** với **ngân sách thời gian chờ đơn điệu** (`55<65<75s` mặc định; `90<105<115s` Ollama override) và **hủy xuyên suốt tới socket Ollama** (PR30).
- [ ] G4 · *Đang hoàn thiện*: Đã đạt `T08`, `T09` (checkpoint v4 + restart sống `4,37s`), `T15` (2 gateway sống), `T19`, `T20` hậu PR28 (`pg_dump` `178,50 MB` → khôi phục sạch 10/10 bảng, 100% khớp luồng), Mốc 1 đủ 3 thứ tự `a_first / reverse / interleaved` (36.000 mẫu, 50 WS + 1 Chrome DOM `120/120` trực tiếp) và công cụ nhiều trình duyệt thật (`4` phiên Chrome tách biệt đạt p95 `800 ms`; đo ngưỡng bão hòa RAM máy khách ở `10` phiên Chrome). **Chưa đạt / còn mở**: **50 trình duyệt Chrome thật đồng thời**, giữ tải **30 phút (180.000 mẫu)** và **8 giờ (2.880.000 mẫu)** do giới hạn RAM/đĩa laptop thử (`15,71 GiB` RAM, `C:` trống `14,64 GiB`).
- [ ] G5 · *Chưa kiểm chứng*: Chưa thử trên thiết bị **ESP32 vật lý thật (`T16`)**, chưa khảo sát 1.000 thiết bị, chưa triển khai chứng chỉ TLS tên miền công khai Internet, và chưa bật tự xóa dữ liệu theo chính sách lưu giữ.

Phạm vi là dữ liệu riêng của người dùng, thiết bị, web, xử lý luồng, AI và hạ tầng liên quan. Đây là rà soát thiết kế và yêu cầu phòng vệ. Chưa kiểm thử xâm nhập, chưa xác minh toàn bộ đường truy cập lúc chạy, chưa chứng minh khả năng chịu tải. Không suy diễn một mục cần kiểm tra thành sự cố rò rỉ đã xảy ra.
