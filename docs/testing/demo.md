# Kiểm thử luồng cảm biến SMURF

## Thử tín hiệu IoT trên giao diện

[Xem ảnh lượt thử mưa bão](mo-phong-mua-bao.png). Đã kiểm tra bằng Chrome trên Docker cục bộ cả bốn kịch bản, tải lại trang, tạm dừng và khôi phục. Mẫu xác nhận mưa bão có lượng mưa 45,4 mm/h và gió 21,6 m/s. Mẫu đối chứng mưa lớn có lượng mưa 58,9 mm/h và gió 3,2 m/s. Số đo trên thẻ tiếp tục cập nhật sau thời điểm cảnh báo.

Mở [Mô phỏng IoT](http://localhost:3000/simulation) sau khi [khởi động bằng cấu hình cục bộ](../engineering/khoi-dong-cmd.md). Nguồn phát chạy trong Docker, dùng chung giữa các tab và tiếp tục phát khi đóng trình duyệt. Khi khởi động lại container simulator, nguồn trở về bình thường.

1. Chờ dòng **MQTT đã kết nối** và **6/6 thiết bị**. Bộ mô phỏng phát 6 bản tin mỗi 2 giây.
2. Bấm **Phát tín hiệu mưa bão**. Theo dõi lượng mưa và tốc độ gió. Khoảng 4–8 giây sau, kiểm tra **Kết quả lượt thử**. Chọn **Xem cảnh báo** để kiểm tra bản tin có nhãn [Mô phỏng].
3. Bấm **Mưa lớn** làm đối chứng. Mưa vẫn lớn nhưng gió giảm, lượt mới phải báo mưa lớn thay vì mưa bão.
4. Thử hai nút còn lại theo bảng. Bấm lại một nút để tạo lượt mới có mã riêng.
5. Bấm **Tạm dừng** để ngừng phát bản tin. Các màn hình khác có thể hiện mẫu cuối trong 120 giây trước khi báo dữ liệu cũ. Bấm **Phát lại bình thường** hoặc **Khôi phục bình thường** khi kết thúc.

| Nút | Dữ liệu tạo ra | Điều kiện nhận diện từ 3 mẫu cùng thiết bị liên tiếp |
| --- | --- | --- |
| Phát tín hiệu mưa bão | Mưa 42–65 mm/h, gió 21–29 m/s | STORM khi mưa ≥ 30 mm/h và gió ≥ 17 m/s |
| Mưa lớn | Mưa 42–65 mm/h, gió 3–6 m/s | RAIN khi mưa ≥ 30 mm/h và gió < 17 m/s |
| Hạn hán | Độ ẩm đất 14–19% | DRY_SOIL khi độ ẩm đất < 25% |
| Lỗi máy bơm | Công suất khoảng 850 W, lưu lượng 0 L/phút | PUMP_FAULT khi công suất ≥ 500 W và lưu lượng < 1 L/phút |

Đây là ngưỡng kiểm thử phần mềm, không dùng để xác nhận thiên tai thực tế. Nút chỉ đổi số đo ở nguồn. Stream Engine đọc bản tin từ MQTT qua Kafka và xét 3 mẫu liên tiếp cách nhau tối đa 4 giây. Mã lượt giúp đối chiếu cảnh báo với lần bấm. Quy tắc chạy song song với cửa sổ tổng hợp thông thường, không cần LLM. Dashboard và lịch sử dùng chung dữ liệu thử nghiệm nên cảnh báo từ cửa sổ cũ có thể còn sau khi đổi chế độ.

Đây là các ca nghiệm thu cần chạy trên Docker. Bắt đầu theo [hướng dẫn vận hành](../engineering/van-hanh.md). Mỗi ca ghi lại thời gian, mã thiết bị, dữ liệu quan sát, kết quả thực tế và ảnh nếu có lỗi.

| Ca | Thao tác | Kết quả mong đợi |
| --- | --- | --- |
| T01 | Kiểm tra trạng thái container và gọi API health | API trả phản hồi, các dịch vụ cần cho demo không liên tục khởi động lại |
| T02 | Mở Redpanda Console tại http://localhost:8088, tìm topic_raw và xem hai bản tin liên tiếp | Có dữ liệu mới, xác định được mã thiết bị và thời điểm đo |
| T03 | Mở http://localhost:3000/live-sensors và so một thiết bị với API telemetry/latest | Đúng mã, đúng đơn vị, dữ liệu cập nhật qua các lần đo |
| T04 | Theo dõi nhóm bản tin đã tổng hợp và mở http://localhost:3000/ai-insights | Với kịch bản có tín hiệu đủ điều kiện cảnh báo, xác định được cảnh báo và dữ liệu làm căn cứ. Nếu chưa có bộ mẫu đủ điều kiện, đánh dấu chưa chạy |
| T05 | Mở http://localhost:3000/plans-tasks và so với API tasks khi có tác vụ | Tác vụ khớp khu vực và thông tin nguồn |
| T06 | Mở Cảm biến, chạy `docker compose @compose pause simulator`, đợi 125 giây rồi chạy `docker compose @compose unpause simulator` | Sau hơn 120 giây không có mẫu mới, API báo STALE và trang Cảm biến hiện Dữ liệu cũ. Khi có mẫu mới, thời điểm đo tăng và API báo ONLINE |

## Ghi kết quả

| Mã ca | Mã thiết bị | Thời điểm | Quan sát | Đạt, lỗi hoặc chưa chạy |
| --- | --- | --- | --- | --- |
| T01 | 6 thiết bị | 22/12/2026 | 11 container chạy, backend OK, Fuzzy ok, Agent Core kết nối Kafka và báo 6/6. Sau khi chuyển cấu hình demo sang Ollama, llm_reachable trả true | Đạt phần hạ tầng |
| T07 | Ollama | 22/12/2026 | Gọi trực tiếp Router Agent trong container với “Lập kế hoạch tưới nước cho khu A”. Qwen2.5 7B trả PLAN_IRRIGATION và ZONE_A sau 29,56 giây trên CPU | Đạt bước phân loại, chưa chạy cả phiên |
| T02 | TANK_01, SUN_01 | 22/12/2026 | Đọc hai bản tin cuối bằng rpk, Console trả 200 | Đạt qua dòng lệnh |
| T03 | SOIL_01 | 22/12/2026 | Chrome và API cùng hiển thị 80% và 27,6°C cho mẫu 17 giờ 49 phút 58 giây. Lịch sử trả 25 mẫu | Đạt |
| T04 | 6 thiết bị | 22/12/2026 | Chrome hiển thị dự báo theo quy tắc cục bộ, trùng thời điểm và kết luận bình thường trong log ai-agent. Chưa có cảnh báo bất thường trong mẫu này | Chưa chạy đủ |
| T05 | PUMP_01 | 22/12/2026 | Đã thử tạo phiếu với mô hình và Kafka giả lập, thử hiển thị tác vụ bằng dữ liệu kiểm thử | Chưa chạy đầu cuối với mô hình thật |
| T06 | 6 thiết bị | 22/12/2026 | Tạm dừng simulator 125 giây, cả 6 thiết bị STALE. Chrome hiện Dữ liệu cũ. Sau khi mở lại 6 giây, cả 6 ONLINE. Chrome và API cùng ghi nhận nhiệt độ đất 28,1°C | Đạt |

## Chạy lại kiểm thử Agent Core

Từ gốc kho mã trong PowerShell với môi trường Python của Agent Core đã cài phụ thuộc kiểm thử.

```powershell
Push-Location Smurf/services/agent-core
.\.venv\Scripts\python -m pytest tests/test_ticket_flow.py -q
.\.venv\Scripts\python -m pytest -q --disable-warnings --ignore=tests/test_llm_client_live.py --ignore=tests/test_kafka_consumer_live.py
Pop-Location
```

Lệnh đầu chạy bốn ca gồm tạo phiếu thành công, bằng chứng không tồn tại, gửi Kafka thất bại và lịch tưới cần người duyệt. Lệnh thứ hai bao gồm bốn ca trên. Hai lệnh không kiểm tra chất lượng câu trả lời của mô hình thật.
