# AgriMind v2 · Rà soát độc lập các phần đã triển khai

Ngày 23/12/2026. Mốc Git là `990bd78` cộng các thay đổi chưa commit trong thư mục làm việc tại thời điểm kiểm tra. Gemini đang tiếp tục làm việc. Đánh giá này không thay đổi mã ứng dụng hay trạng thái các dịch vụ đang chạy.

**Kết luận** — Cần mở lại G3 và phần gửi bù của G2. Giữ G4, G5 ở trạng thái chưa hoàn tất. Đã có chức năng và kiểm thử cơ bản cho G0, G1. Chưa đủ bằng chứng nghiệm thu toàn bộ luồng trên môi trường triển khai thật.

## Bằng chứng chạy độc lập

| Phần | Kết quả |
| --- | --- |
| Backend và frontend | Cả hai qua TypeScript với `--noEmit --incremental false`. Chưa chạy lại build phát hành |
| `node Smurf/tools/iot-v2-test/run_t00.mjs` | 12/12 kiểm tra hợp đồng và bộ phát mẫu đạt |
| Stream Engine, bộ có sẵn | 10/10 đạt trong image v2 với mã nguồn gắn chỉ đọc |
| Agent Core | 220 đạt, 4 bỏ qua, 1 cảnh báo. Test RAG v2 riêng cũng đạt. Không thử nhà cung cấp LLM thật |
| [5 ca bổ sung](review_stream_cases.py) | Cả 5 thất bại trên mã đang kiểm tra |
| Snippet MQTT Python do giao diện tạo | Thay client bằng bộ giả không gửi ACK ứng dụng. Sau 120 lượt mô phỏng có 120 lần publish, 120 seq khác nhau và 120 mẫu pending. Không có lượt gửi lại |

Không chạy lại bài E2E ghi dữ liệu, pause broker, bài tải hay migration trên stack đang dùng chung với Gemini. Số liệu E2E và tải trong [báo cáo cũ](bao-cao-nghiem-thu.md) là bằng chứng tham khảo của lần chạy trước. Chưa có cơ sở kết luận đã xảy ra rò rỉ giữa tài khoản từ các phép thử dưới đây.

## Lỗi cần sửa theo ưu tiên

| ID | Mức | Kết quả thực tế và tác động | Điều kiện đóng |
| --- | --- | --- | --- |
| R01 | P0 | Phút đã chốt có 60 mẫu 30%. Mẫu 90% đến muộn làm engine phát lại **cùng window_key** với 1 mẫu, trung bình 90%. [Saver](../../../Smurf/services/database-saver/saver_v2.py#L68) giữ số lượng lớn hơn nhưng lấy metrics mới. Rủi ro lưu 60 mẫu với trung bình 90% được suy ra từ SQL, chưa thử ghi PostgreSQL | [Engine](../../../Smurf/services/ingestion-stream-engine/src/v2_engine.py#L435) phải ghi lịch sử riêng hoặc tính lại đủ 61 mẫu với trung bình 30,98%. Saver cập nhật cả số lượng và metrics theo cùng phiên bản, bỏ bản cũ. Thêm kiểm thử tích hợp đọc lại DB |
| R02 | P0 | Hai mẫu bão ở ZA rồi một mẫu ở ZB đã phát STORM tại ZB. [Trạng thái quy tắc](../../../Smurf/services/ingestion-stream-engine/src/v2_engine.py#L182) được giữ khi đổi khu | Tách theo binding, khu và phiên bản quy tắc phù hợp. Chỉ phát khi có đủ ba mẫu ở ZB. Xử lý rõ cảnh báo đang mở của ZA. Thử thêm đổi cây giữa chuỗi |
| R03 | P0 | Mẫu MQTT chỉ lưu pending và xóa khi có ACK. Khi ứng dụng không trả ACK, mẫu cũ chưa có cơ chế gửi lại, bộ nhớ tiếp tục tăng | Sửa [snippet MQTT](../../../Smurf/services/web-frontend/src/app/lib/iotSnippets.ts#L239). Giới hạn hàng đợi, gửi lại cùng boot_id và seq, có timeout, backoff, xử lý mã từ chối và thống kê khoảng mất. Thử 30 giây mất mạng và mất ACK sau khi server đã lưu. Kiểm tra ESP32 riêng vì vòng lặp HTTP hiện tăng seq trước khi biết kết quả |
| R04 | P1 | Đổi hồ sơ ở giây 5. Tra các giây 1, 6, 16 cho phiên bản 1, 1, 2. [Cache theo nhóm 15 giây](../../../Smurf/services/ingestion-stream-engine/src/v2_engine.py#L402) trả sai phiên bản ở giây 6 | Tra theo khoảng hiệu lực, vô hiệu cache khi đổi hồ sơ, thử cả gửi bù theo giờ đo. Phải ra 1, 2, 2. Kiểm tra khóa cửa sổ chứa phiên bản khi cùng một phút có hai hồ sơ |
| R05 | P1 | Chuyển khu sau 2 giây rồi tiếp tục phát đến giây 69. Chỉ nhận cửa sổ ZB 58 mẫu. Cửa sổ ZA 2 mẫu vẫn treo vì [chỉ đóng phạm vi hiện hành](../../../Smurf/services/ingestion-stream-engine/src/v2_engine.py#L321) | Khi mốc thời gian cho phép, đóng cả các phạm vi trước, đánh dấu thiếu mẫu, thu hồi bộ đệm. Kiểm thử khi thiết bị ngừng hẳn và lúc đổi hồ sơ |
| R06 | P1 | Với dữ liệu liên tục 1 Hz, cửa sổ trượt 10 phút từ giây 55 đến 655 chứa 601 mẫu do [lấy cả hai đầu mút](../../../Smurf/services/ingestion-stream-engine/src/v2_engine.py#L344) | Chốt quy ước nửa mở đồng nhất với cửa sổ phút, ví dụ [đầu, cuối). Đủ 600 giây liên tục phải có 600 mẫu, thử thêm mẫu nằm đúng biên |

## Các mục cần xác minh trước khi tích hoàn thành

- **G1, T04, T10.** [Bộ E2E](../../../Smurf/tools/iot-v2-test/run_acceptance_e2e.mjs#L15) mặc định dùng HTTP và WS loopback. Nhãn HTTPS/WSS trong báo cáo cần kèm bằng chứng có điểm kết thúc TLS hoặc chạy lại trên HTTPS/WSS. Nhánh gửi 60 mẫu tạo thời gian đo sẵn và đợi 450 ms giữa các lượt. Tách phép thử gửi bù khỏi đo thực 60 giây.
- **G1, T10, T13.** [Dashboard](../../../Smurf/services/web-frontend/src/app/components/MultiTenantDashboard.tsx#L146) giữ điểm biểu đồ đang chờ trong một mảng. Thử đổi nhanh giữa hai thiết bị cùng tài khoản trong một giây, ngắt mạng rồi nối lại và dừng cảm biến trên 10 chu kỳ. Xác nhận thiết bị cũ không thêm điểm lên đường mới, tải bù lịch sử đúng, trạng thái chuyển chậm và offline khi không còn frame. Chưa tái hiện bằng trình duyệt trong lần này.
- **G3, T17.** [API RAG v2](../../../Smurf/services/agent-core/api/rag_v2.py#L133) ghép câu trả lời từ số đo, cảnh báo và tài liệu. Cấu hình LLM thay đổi nhãn trạng thái. Chưa thấy bước gọi mô hình sinh văn bản ở tuyến này. Tách nghiệm thu RAG khi tắt LLM với kiểm thử kích hoạt LLM có phản hồi thật, hàng đợi, timeout và hủy kết quả khi đổi quyền.
- **G4, T09.** [Consumer xử lý luồng](../../../Smurf/services/ingestion-stream-engine/src/v2_engine.py#L518) còn tự commit, trạng thái cửa sổ trong RAM. Thử khởi động lại giữa cửa sổ, khôi phục trạng thái gắn với offset và đợi xác nhận đầu ra. Không đánh đồng checkpoint của saver với khôi phục engine.
- **G4, T18.** [Số liệu 100 thiết bị](load_100dev_15s.json) ghi 1.500 gói danh nghĩa trong 15 giây và hai kết nối WS. [Cách tính](../../../Smurf/tools/iot-v2-test/run_load_1hz.mjs#L174) mới so số lượng ID nhận với số ID đã chấp nhận. Cần so hiệu hai tập ID từng bên, kiểm tra cả số mẫu dự kiến, số bị giới hạn và trùng. Cho bài đo thất bại khi thiếu ID hoặc không đạt SLO. Độ trễ hiện dừng lúc Node nhận frame, cần đo thêm lúc trình duyệt vẽ xong. Chưa xác nhận 50 trình duyệt, 30 phút hoặc 8 giờ.
- **G4–G5.** Cần hoàn thiện T15 hai gateway, T16 ESP32 thật, T19 quay lui và đối soát phần phát sinh sau mốc chuyển, T20 khôi phục từ bản sao và xác nhận chính sách lưu/xóa. Diễn tập SQLite tổng hợp chưa thay thế kiểm thử khôi phục.

## Lệnh chạy lại 5 ca mới

PowerShell từ thư mục gốc với image v2 đã build. Lệnh dùng container tạm không có mạng và gắn mã nguồn chỉ đọc. Không cần khởi động stack chính.

```powershell
$root = (Resolve-Path .).Path
docker run --rm --network none -v "${root}:/review:ro" -w /review --entrypoint python agrimind_v2_test-stream-engine-v2 -B docs/testing/iot-v2/review_stream_cases.py
```

Sau khi sửa, chạy lại cả 5 ca mới cùng 10 bài có sẵn. Ca R04 gọi hàm tra hồ sơ nội bộ, cần cập nhật điểm gọi nếu thay giao diện của hàm. Nếu thiết kế đóng cửa sổ cũ chuyển sang bộ hẹn giờ, bổ sung đồng hồ giả trong ca R05. Giữ nguyên điều kiện nghiệp vụ. Chỉ đóng R01 khi đã đối soát DB và R03 khi đã kiểm tra gửi bù.
