# Quản lý pH nước tưới và bồn chứa nước (PH_01 & TANK_01)

## 1. Kiểm soát độ pH nước tưới (`PH_01`)
- **Khoảng an toàn phổ biến:** **5,5 – 8,5 pH** (tối ưu cho phần lớn rau màu và cây ăn quả là **6,0 – 6,8 pH**).
- **Khi pH < 5,5 (nước chua):** Giảm khả năng hấp thu Canxi, Magie, Lân; có thể gây ngộ độc sắt/nhôm cho rễ non. Cần kiểm tra lại nguồn nước, liều phân bón hòa tan hoặc sục rửa cảm biến hiệu chuẩn lại đầu đo pH.
- **Khi pH > 8,5 (nước kiềm cao):** Cây dễ thiếu vi lượng sắt (lá non vàng gân xanh), đường ống nhỏ giọt dễ đóng cặn canxi. Cần kiểm tra lọc và xử lý điều chỉnh pH trước khi tưới.

## 2. An toàn mực nước bồn chứa (`TANK_01`)
- **Ngưỡng cảnh báo an toàn:** Mực nước dưới **20%** được AgriMind đánh dấu cảnh báo `TANK_WATER_DEFICIT` và Policy Gate **chặn lập lịch tưới tự động** để tránh chạy khô làm cháy máy bơm.
- Trước mỗi phiên tưới lớn (trên 500 L), cần kiểm tra mực nước `TANK_01` đủ đáp ứng và xác nhận van cấp nước bổ sung vào bồn hoạt động bình thường.
- Định kỳ vệ sinh lưới lọc đáy bồn để tránh cặn bẩn làm tắc đường hút máy bơm `PUMP_01`.
