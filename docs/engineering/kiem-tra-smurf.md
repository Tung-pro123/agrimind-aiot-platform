# SMURF · Kế hoạch kiểm tra và sửa lỗi 22/12/2026

Phạm vi là ứng dụng trong `Smurf/docker-compose.yml`, gồm frontend, backend, xử lý sự kiện, lưu trữ, AI và bộ mô phỏng. Các công cụ thử nghiệm và máy chủ chấm thi ở ngoài thư mục Smurf có vòng đời riêng. Dùng [cấu hình cục bộ](van-hanh.md) cho diễn tập.

## Kết quả chạy cục bộ ngày 22/12/2026

Đã chạy 11 dịch vụ trong Compose. Dữ liệu do simulator tạo. Đã xác nhận Agent Core kết nối Ollama và mô hình thật phân loại yêu cầu. Chưa xác nhận toàn bộ phiên chat qua giao diện.

| Phần | Đã kiểm tra | Giới hạn |
| --- | --- | --- |
| Web | Next.js build thành công. Sáu trang trả HTTP 200 trên Docker. Kiểm thử trình duyệt với phản hồi dựng sẵn cho dữ liệu 0%, lỗi API, duyệt kế hoạch và xác minh tác vụ | Chưa kiểm tra mọi thao tác giao diện với hệ thống thật. Hồ sơ cần đăng nhập, cài đặt chủ yếu hiển thị chẩn đoán |
| API | NestJS build thành công. Backend dùng Node 24, SQLite READY, Kafka nhận và gửi được. Đã kiểm tra REST, WebSocket và đọc lại kế hoạch, tác vụ sau restart | Kiểm thử quyết định qua backend dùng Agent Core giả lập. Xác nhận cảnh báo còn lưu trong bộ nhớ |
| Cảm biến | Đã đọc bản tin từ Redpanda. API nhận 6 thiết bị và trả 25 mẫu lịch sử SOIL_01. Agent Core đạt 6/6 sau khi gom các lần ghi SQLite theo đợt. Đã quan sát độ trễ hàng đợi giảm từ khoảng 17.000 bản tin về 0 | Số liệu tại thời điểm đo. Khi simulator tiếp tục phát, số bản tin đang chờ có thể tăng lại |
| Agent Core | 216 ca cục bộ đạt. Sửa khởi động, trường dữ liệu mô hình, định dạng sự kiện SSE, phiếu kiểm tra, kế hoạch chờ duyệt và đối chiếu bằng chứng. Qua proxy NestJS, chat thiếu mô hình trả sự kiện cuối FAILED | Hai tệp kiểm thử live được loại khỏi lệnh. Ca tạo phiếu thành công và lịch tưới dùng phản hồi mô hình cùng producer giả lập. Việc đọc lại phiếu ở Agent Core dùng bộ nhớ riêng, chưa xác nhận lưu bên NestJS |
| Fuzzy | Sửa cài đặt PyTorch CPU và bổ sung matplotlib. Gunicorn khởi động được, API health trả 200 | Chưa xác minh độ chính xác dự báo ngoài thực địa hoặc đường truyền kết quả tới dashboard |

## Việc cần làm tiếp theo

1. **P0 trước khi demo chat.** Đã kiểm tra kết nối theo [hướng dẫn](van-hanh.md). Tiếp theo, tạo phiếu PUMP_01 trên web, so mã phiếu giữa phiên, topic_tasks và API tasks. Kiểm tra dữ liệu sau khi khởi động lại backend. Lặp lại với lịch cần duyệt, cả đồng ý lẫn từ chối.
2. **P1 về nghiệp vụ.** Hoàn thiện hỏi dữ liệu, xem lại phiên và báo cáo. Ba luồng này hiện kết thúc FAILED. Bổ sung giải thích trên giao diện. Kiểm tra người nhận phiếu, bằng chứng đúng thiết bị và xử lý dữ liệu cũ. Chuẩn hiệu suất bơm đang dựa vào simulator 32,5 L/phút ở 850 W, cần hiệu chỉnh bằng số đo thực tế.
3. **P1 về độ bền.** Lưu phiên và xác nhận cảnh báo qua restart. Bổ sung hàng đợi giao dịch cho quyết định đã ghi vào SQLite nhưng gửi Kafka lỗi. Đối chiếu trạng thái giữa hai API sau khi phê duyệt và sau khi xác minh thất bại.
4. **P1 về demo.** Hoàn thành T04 và T05 trong [kịch bản](../testing/demo.md). Kiểm tra kết quả fuzzy ở topic đầu ra và xây dựng nơi hiển thị nếu chọn đưa vào demo. T06 đã đạt khi tạm ngắt nguồn mẫu 125 giây rồi khôi phục.

## Kế hoạch ban đầu và tiêu chí nghiệm thu

| Ưu tiên | Phụ trách | Lỗi cần xử lý | Cách nghiệm thu |
| --- | --- | --- | --- |
| P0 | Sol frontend | Tổng quan thiếu thành phần, đường dẫn API và WS dễ lệch khi đổi máy | Cài từ lockfile, build đủ sáu trang, mở trên trình duyệt. Thử backend tắt rồi bật lại. |
| P0 | Sol backend | Route tác vụ trùng, dữ liệu duyệt chỉ ở cache, sự kiện cập nhật có thể ghi đè dữ liệu gốc | Gửi bản ghi rồi cập nhật trạng thái. So REST, WebSocket và SQLite. Khởi động lại backend và đọc lại. |
| P0 | Sol xử lý dữ liệu | Cùng mẫu được phát nhiều lần. Thiếu định danh trạm qua bước gom cửa sổ | Bơm một mẫu cho từng loại thiết bị. Kiểm tra mã, đơn vị và số mẫu sau từng bước, cả khi gặp bản tin lỗi. |
| P0 | Tích hợp | Import đặt trước chỉ thị Python làm Agent Core không khởi động được | Biên dịch toàn bộ gói, import orchestrator, chạy thử API và bộ kiểm thử. |
| P1 | Sol frontend | Kế hoạch và phản hồi đang hiển thị dữ liệu dựng sẵn, trạng thái kết nối gây hiểu sai | Mỗi hành động chờ kết quả API, lỗi hiện rõ, dữ liệu rỗng không tạo cảnh báo giả. |
| P1 | Sol backend | SQLite và Kafka có thể mất bản tin khi ghi lỗi hoặc broker chạy muộn | Kiểm tra retry, lưu offset theo partition, đọc lại sau restart và thử bản tin lặp. |
| P1 | Sol xử lý dữ liệu | Fuzzy chờ đủ tám chỉ số ở từng thiết bị trong khi mỗi thiết bị chỉ phát một phần | Dùng cửa sổ có đủ chỉ số từ nhiều thiết bị và một trường hợp thiếu chỉ số. Đối chiếu dữ liệu đầu ra và nơi tiêu thụ. |
| P1 | Tích hợp | Điều phối có thể dùng khu A cho yêu cầu khu B. Cấu hình dịch vụ và khóa truy cập cũ gây xung đột khi demo | Kiểm tra nhận diện khu và truyền qua các bước. Kiểm tra Compose hợp nhất, giới hạn MQTT ở mạng demo, loại tệp môi trường ra khỏi build. |

## Điều kiện chốt từng vòng

1. **Build.** Cài phụ thuộc, kiểm tra Python, Next.js và NestJS. Tách lỗi do môi trường khỏi lỗi chương trình. So sánh biến môi trường, cổng và các đường dẫn volume.
2. **Dữ liệu.** Theo một mã cảm biến từ simulator qua MQTT, Redpanda, API, web và lịch sử. Đổi thời điểm đo và dừng nguồn mẫu để quan sát trạng thái mất dữ liệu.
3. **Nghiệp vụ.** Tạo yêu cầu mới, theo dõi phiên, mở kế hoạch hoặc tác vụ và xác nhận trạng thái sau khi tải lại. Ghi rõ các bước dùng dịch vụ giả lập. Không tính phản hồi thiếu bằng chứng là kết quả chạy mô hình thành công.
4. **Hồi quy.** Thử lại khi mất kết nối, dữ liệu trống, quyết định lặp và lỗi lưu trữ. Kiểm tra lịch sử bằng mã phiên hoặc thiết bị. Lưu kết quả vào [kịch bản kiểm thử](../testing/demo.md).

## Công việc sau khi luồng chính ổn định

- Xác minh từng mô hình bằng đầu vào đã gắn nhãn, đo độ trễ đầu cuối và tỷ lệ cảnh báo đúng. Kiểm tra riêng đầu ra phụ của fuzzy-agent có đến được giao diện.
- Rà nguồn lịch trực nhân viên trong Agent Core. Dữ liệu mẫu cần có nhãn rõ trước khi trình bày. Quyết định nguồn dữ liệu thay thế trước khi triển khai tại trang trại.
- Kiểm tra việc lưu phiên tác tử qua restart, quyền thực hiện thay đổi, giới hạn theo khu trồng và vận hành nhiều người dùng trước khi mở dịch vụ ra mạng.
- Chủ quản khóa cần thu hồi và thay mới các thông tin truy cập đã xuất hiện trong lịch sử upstream. Không đưa thông tin đăng nhập vào log hoặc báo cáo.
