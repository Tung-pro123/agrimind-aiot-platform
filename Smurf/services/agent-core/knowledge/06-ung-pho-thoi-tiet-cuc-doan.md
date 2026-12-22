# Quy trình ứng phó thời tiết cực đoan (Mưa bão, Mưa lớn, Hạn hán)

## 1. Phân biệt Mưa bão (`STORM`) và Mưa lớn (`RAIN`)
- **Mưa bão (`STORM`):** Cường độ mưa từ **30 mm/h trở lên** kèm gió mạnh từ **17 m/s trở lên** xác nhận qua 3 mẫu liên tiếp từ `WEATHER_01`.
  - **Hành động ưu tiên:** Dừng mọi lịch tưới đang chờ; gia cố nhà lưới, cọc chống cây leo (Cà chua); kiểm tra rãnh thoát nước chống ngập úng cục bộ; che chắn tủ điện và máy bơm `PUMP_01`.
- **Mưa lớn (`RAIN`):** Cường độ mưa ≥ 30 mm/h nhưng tốc độ gió nhẹ (< 17 m/s).
  - **Hành động ưu tiên:** Tạm hoãn lịch tưới tự động do nước mưa đã bổ sung độ ẩm đất; theo dõi độ ẩm `SOIL_01` sau mưa và kiểm tra độ ẩm không khí tăng cao để phòng nấm bệnh lá.

## 2. Ứng phó Hạn hán & Nắng nóng (`DRY_SOIL`)
- **Dấu hiệu:** Độ ẩm đất `SOIL_01` tụt xuống dưới **25%**, nắng gắt (`SUN_01` > 75.000 lux) và nhiệt độ không khí `WEATHER_01` trên 35°C.
- **Hành động ưu tiên:**
  - Không tưới dồn một lần lượng quá lớn giữa trưa nắng gắt (dễ bốc hơi và gây sốc nhiệt rễ).
  - Chia nhỏ thành 2 đợt tưới mát (sáng sớm & chiều mát), kết hợp phủ rơm/màng phủ giữ ẩm gốc và kiểm tra mức dự trữ bồn nước `TANK_01`.
