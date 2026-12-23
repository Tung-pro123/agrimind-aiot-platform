# 2 · Người dùng tự kết nối thiết bị

[Quay về kế hoạch](README.md) · [Công việc triển khai](03-cong-viec.md)

Mở rộng [trang Cài đặt](../../../Smurf/services/web-frontend/src/app/settings/page.tsx) và [mẫu kết nối](../../../Smurf/services/web-frontend/src/app/lib/iotSnippets.ts). Giữ chức năng tạo thiết bị, thay khóa, tạm ngừng và gửi thử hiện có. Thêm đường dẫn **Thiết bị → Kết nối thiết bị mới** từ trang theo dõi. Nội dung và API dưới đây là đích triển khai.

## Hành trình từ thiết bị mới đến mẫu đầu tiên

| Bước và nút | Người dùng nhập hoặc chọn | Kết quả hệ thống phải hiển thị |
| --- | --- | --- |
| 1. **Tạo trang trại** → **Thêm khu** | Vườn nhà, Khu A, cà chua, ra hoa, múi giờ | Phạm vi hiện tại, ngưỡng và đơn vị. Cho phép kết nối trước khi có cây, ghi rõ chưa đủ điều kiện đánh giá theo hồ sơ |
| 2. **Thêm thiết bị** | Độ ẩm 01, cảm biến đất, Khu A, chu kỳ 1 giây, ESP32 hoặc thiết bị tự cấu hình | UUID và mã hiển thị. Nhắc người dùng kiểm tra phần cứng có hỗ trợ tần suất lấy mẫu này. Nếu chỉ đo mỗi 10 giây, đặt đúng chu kỳ |
| 3. **Chọn kết nối** | MQTT qua TLS cho kết nối liên tục hoặc HTTPS nếu firmware chỉ hỗ trợ HTTP | Hiển thị đúng máy chủ, phương thức, cổng, định dạng, cách xác minh chứng chỉ và trạng thái dịch vụ. Khóa lựa chọn chưa được triển khai |
| 4. **Ánh xạ dữ liệu** | Dán JSON mẫu, chọn `moisture` → độ ẩm đất %, `soilTemp` → nhiệt độ đất °C | Xem trước dữ liệu chuẩn hóa, báo trường thiếu hoặc sai đơn vị. Xem trước chưa lưu vào lịch sử thật |
| 5. **Cấp thông tin kết nối** | Xác nhận tên, khu, nguồn thật và giao thức | Hiển thị một lần bí mật riêng. Nút sao chép từng trường và tải mẫu cấu hình có chỗ trống cho bí mật. Không lưu bí mật vào localStorage hay URL |
| 6. **Hướng dẫn lắp đặt** | Chọn ESP32, Python trên gateway hoặc cấu hình thủ công | Hướng dẫn đồng bộ giờ, kết nối mạng, cài thư viện, nhập địa chỉ và khóa, nạp cấu hình, xem thông báo trạng thái. Tách thông tin Wi-Fi khỏi ứng dụng web |
| 7. **Chờ dữ liệu thật** | Bật thiết bị. Có nút **Gửi thử trên web** riêng | Hiện từng mốc đã tiếp nhận, đã lưu, đã xử lý, đã lên màn hình kèm thời gian. Mẫu từ nút thử luôn có nhãn thử, không thể làm thiết bị thật chuyển sang trực tuyến |
| 8. **Kiểm tra 60 giây** | Chọn **Đo tần suất** | Đếm mẫu duy nhất, số thứ tự thiếu, mẫu lặp, trễ, thời điểm cuối và chu kỳ trung vị. Hiện dữ liệu đo thực tế, cho kiểm tra lại |
| 9. **Mở bảng theo dõi** | Chọn thiết bị vừa tạo | Biểu đồ, trạng thái kết nối, khu, hồ sơ cây, lịch sử, cảnh báo và thời điểm AI phân tích gần nhất. Không tự thêm thiết bị demo |

**Gợi ý khi chưa có mẫu** — Sau 10 giây hiển thị hướng dẫn kiểm tra nguồn, mạng, đồng hồ, địa chỉ máy chủ, chứng chỉ, cổng, quyền và định dạng. Sau 60 giây vẫn cho phép quay lại bước cấu hình mà không tạo thiết bị trùng. Một máy thử dùng địa chỉ cục bộ có thể không nhận thiết bị khác trên Wi-Fi. Khi chưa cấu hình điểm nhận bên ngoài, ghi rõ “Chỉ dùng được trên máy chạy AgriMind” và ẩn nút sao chép thông số cho phần cứng ngoài máy.

## Hợp đồng giữa thiết bị và máy chủ

Ví dụ một lượt đo. Khi tạo mẫu chạy được phải lấy giờ hiện tại và tăng `seq` mỗi giây.

```json
{
  "boot_id": "boot-07",
  "seq": 42,
  "measured_at": "2026-12-23T08:00:00.000Z",
  "metrics": {"moisture": 30.0, "soilTemp": 24.5}
}
```

| Thành phần | HTTPS | MQTT qua TLS |
| --- | --- | --- |
| Điểm nhận đề xuất | `POST /api/v2/iot/ingest`, JSON, kết nối tái sử dụng | Broker do cấu hình triển khai cung cấp, ví dụ cổng 8883, kết nối liên tục |
| Danh tính | `X-Device-Key` riêng cho thiết bị, kênh TLS | Tài khoản riêng trên broker hoặc chứng chỉ thiết bị, client ID do hệ thống cấp |
| Định tuyến | Máy chủ tra đăng ký theo danh tính thiết bị | Chỉ cho phát tới `agrimind/v2/devices/{device_uuid}/telemetry`, QoS 1, không retain dữ liệu đo |
| Xác nhận | 202 đã ghi bền vững, 200 nếu gửi lại cùng mẫu, kèm mã biên nhận và trạng thái | PUBACK chỉ là xác nhận giao thức. Bridge gửi xác nhận ứng dụng theo `boot_id, seq` lên topic riêng `agrimind/v2/devices/{device_uuid}/ack` sau khi lưu thành công |
| Gửi lại | Timeout, 429 hoặc 503 thì đợi theo chỉ dẫn và gửi nguyên mẫu | Thiếu xác nhận ứng dụng thì gửi lại cùng định danh, có giới hạn. Thiết bị chỉ đăng ký nhận xác nhận của chính nó |

Broker phải ràng buộc tài khoản đã cấp với đúng topic và phiên thiết bị. Bridge dùng tài khoản dịch vụ riêng. Chỉ tin UUID trên đường dẫn đã được broker phân quyền, đối chiếu trạng thái đăng ký tại máy chủ. Không dùng trường người gửi tự khai trong payload làm căn cứ sở hữu. Xác nhận việc cấp hoặc thu hồi quyền tại broker trước khi hiển thị thành công. Xem [Mosquitto Dynamic Security](https://mosquitto.org/documentation/dynamic-security/).

**Mã lỗi đề xuất** — 400/422 cho dữ liệu sai kèm tên trường và đơn vị mong đợi, 401/403 cho xác thực hoặc trạng thái không hợp lệ, 409 khi trùng định danh nhưng khác nội dung, 413 khi vượt kích thước cho phép, 429 kèm thời gian đợi, 503 khi chưa thể ghi bền vững. Chuẩn hóa mã lỗi ứng dụng tương ứng cho MQTT sau xác thực. Không trả nội dung đăng ký, thông tin người khác hay bí mật trong phản hồi.

**Nhịp gửi** — Dùng lịch dựa trên đồng hồ đơn điệu, tránh cộng thêm thời gian mạng vào mỗi giây. Tách lấy mẫu và truyền, giới hạn yêu cầu đang chờ, lưu hàng đợi hữu hạn trên thiết bị hoặc gateway. Khi mất mạng giữ thời gian đo và định danh, gửi bù với tốc độ giới hạn, ưu tiên mẫu mới. Nếu đầy phải báo khoảng thiếu. Bắt đầu thử với 1 mẫu/giây, cho phép nhịp bù 2 mẫu/giây tổng cộng và cụm ngắn 5 mẫu, đo lại trước khi chốt. Áp hạn mức chung mỗi chủ và giới hạn tổng dịch vụ để chia tải công bằng.

## API chức năng đích

Dùng tiền tố `/api/v2`. Có thể dùng lại controller cũ qua cùng lớp phân quyền. Bất kỳ đường dẫn cũ nào còn bật phải có cùng kiểm tra và kiểu dữ liệu đầu ra.

| API | Trách nhiệm |
| --- | --- |
| `GET/POST /farms`, `GET/POST /farms/{farm}/zones`, `/zones/{zone}/crop-cycles` | Tạo danh sách lựa chọn theo quyền và hồ sơ theo thời gian hiệu lực |
| `GET/POST /iot/devices`, `GET/PATCH/DELETE /iot/devices/{id}` | Tạo, xem, cập nhật, vô hiệu hóa hoặc ngừng đăng ký. Không trả bí mật trong danh sách |
| `POST /iot/devices/{id}/credentials`, `POST /iot/devices/{id}/rotate-key`, `POST /iot/devices/{id}/revoke` | Cấp, thay và thu hồi thông tin kết nối. Kiểm tra lại người dùng khi thao tác nhạy cảm và ghi nhật ký |
| `POST /iot/devices/{id}/preview`, `POST /iot/devices/{id}/test` | Xem trước ánh xạ và phát sự kiện thử tách riêng |
| `GET /iot/devices/{id}/status`, `GET /iot/devices/{id}/logs` | Theo dõi mẫu đầu, lần cuối, nhịp thực, lỗi dạng rút gọn và tiến trình xử lý. Có phân trang và khoảng thời gian giới hạn |
| `GET /telemetry/latest`, `/telemetry/history/{id}`, `/telemetry/windows`, `/alerts` | Phạm vi do máy chủ kiểm tra, lọc khu và nguồn, phân trang, lấy lại sau gián đoạn |
| `WSS /ws` | Đăng ký khu hoặc thiết bị đã cấp quyền. Sự kiện có phiên bản, loại, ID tài nguyên, mốc đồng bộ, thời điểm và dữ liệu tối thiểu |

## Vận hành sau khi kết nối

- **Chờ mẫu đầu** khi chưa nhận dữ liệu thật. **Trực tuyến** khi còn mẫu mới, **Chậm** khi thiếu 3 chu kỳ, **Mất kết nối** khi thiếu 10 chu kỳ. Đặt ngưỡng này làm giá trị thử. Tách kết nối còn sống khỏi độ mới của phép đo, nhất là lúc gửi bù.
- **Tạm dừng** dừng tiếp nhận mới, ngắt phiên thiết bị nếu cần và lưu lịch sử. **Thay khóa** cấp khóa mới có hướng dẫn cập nhật phần cứng, thu hồi khóa cũ theo chính sách, hỗ trợ thu hồi ngay. **Gỡ thiết bị** giữ lịch sử theo chính sách và đóng liên kết. Xác nhận trước khi xóa dữ liệu.
- **Đổi khu** ghi phiên bản gán mới, lịch sử cũ vẫn ở khu trước. **Chuyển chủ** dùng đăng ký mới. **Đổi tài khoản web** hủy socket, đăng ký, yêu cầu đang chờ, bộ nhớ đệm và đồ thị cũ trước khi tải dữ liệu mới.
- Tài liệu đi kèm phải có hướng dẫn cho người mới, ảnh chụp đã che bí mật, mã mẫu cho cả hai giao thức, cách phục hồi mạng và bảng xử lý lỗi. Ghi rõ kiểu thiết bị đã thử trên phần cứng, kiểu mới chỉ kiểm thử bằng phần mềm.
