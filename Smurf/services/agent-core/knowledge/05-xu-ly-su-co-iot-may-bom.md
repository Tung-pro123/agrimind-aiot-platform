# Chẩn đoán và xử lý sự cố cảm biến & máy bơm IoT

## 1. Lỗi máy bơm có điện nhưng không có nước ra (`PUMP_FAULT`)
- **Dấu hiệu trên AgriMind:** Công suất `PUMP_01` từ **500 W trở lên** (bình thường khoảng 850 W) nhưng lưu lượng `flow_rate` gần **0 L/phút** (< 1 L/phút) liên tiếp trong 3 mẫu đo.
- **Thứ tự kiểm tra hiện trường an toàn:**
  1. **Ngắt nguồn máy bơm ngay** để tránh chạy khô làm cháy phớt và động cơ.
  2. Kiểm tra mực nước bồn `TANK_01` và van khóa đầu hút (xem có bị đóng nhầm hoặc hụt nước mồi không).
  3. Kiểm tra **lọc rác đầu hút** và **van một chiều (lup-pê)** xem có bị kẹt rác hoặc lọt khí gây mất nước mồi.
  4. Kiểm tra cánh quạt bơm và cảm biến lưu lượng (flow sensor) xem có bị kẹt dị vật hay đứt dây tín hiệu.

## 2. Cảm biến báo dữ liệu cũ (`STALE`) hoặc mất tín hiệu (`OFFLINE`)
- **Ý nghĩa trạng thái:**
  - `FRESH` (< 60 giây): dữ liệu mới, đủ tin cậy để lập kế hoạch.
  - `STALE` (trên 120 giây ở giao diện web / 60s–10 phút ở Agent Core): cảm biến chưa gửi bản tin mới; hệ thống chỉ tham khảo và hạ mức tự tin.
  - `OFFLINE` (> 10 phút): hệ thống **không tự bịa số liệu** và tự động tạo phiếu kiểm tra thiết bị.
- **Cách xử lý:** Kiểm tra nguồn pin/adapter của nút cảm biến, kết nối Wi-Fi/MQTT đến broker, kiểm tra đầu dò đất `SOIL_01` có bị tuột khỏi đất hay oxy hóa chân cắm không.
