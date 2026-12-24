# Kịch bản trình diễn 3 phút · AgriMind v2 (Từ cảm biến đến giải thích AI đa khu, đa người dùng)

Mục tiêu: Chứng minh trong 3 phút rằng **hai nông hộ đặt trùng tên khu (`Khu A`) và trùng tên thiết bị (`Độ ẩm 01`) vẫn cách ly tuyệt đối**, cùng độ ẩm `30%` được đánh giá khác nhau tùy hồ sơ cây từng khu, và trợ lý AI luôn trả số đo tức thì kèm giải thích có căn cứ (không tự điều khiển tưới, không bịa khi thiếu dữ liệu).

## Chuẩn bị trước khi bấm giờ (30 giây)
- Stack `agrimind_v2_test` đang chạy (`http://localhost:13000`, `http://127.0.0.1:18000`).
- Mở sẵn 2 cửa sổ trình duyệt cô lập (hoặc 2 profile Chrome):
  - **Trình duyệt A (Anh An):** Trang trại `Vườn Demo` gồm 2 khu — `Khu A` (**Cà chua**, ngưỡng đất mẫu `45–65%`, thiết bị `Độ ẩm 01`) và `Khu A2` (**Nha đam**, ngưỡng đất mẫu `20–40%`, thiết bị `Độ ẩm 02`).
  - **Trình duyệt B (Chị Bình):** Trang trại `Vườn Demo` trùng tên `Khu A` (**Nha đam**, ngưỡng đất mẫu `20–40%`, thiết bị trùng tên `Độ ẩm 01`).
- Không hiển thị hoặc sao chép công khai khóa bí mật thật (`X-Device-Key` / `AGRIMIND_MQTT_SECRET`) lên màn hình chiếu.

---

## Mốc 0:00 – 0:45 · Kết nối thiết bị 1 Hz & Ánh xạ JSON (`/settings`)
1. Trên **Trình duyệt A**, mở **Thiết bị → Kết nối thiết bị mới (`/settings`)**.
2. Chỉ vào 3 điểm thực tiễn cho người mới:
   - Chọn khu (`Khu A`, `Khu A2`), gán hồ sơ cây mẫu (`Cà chua 45–65%`, `Nha đam 20–40%`).
   - Ánh xạ trường JSON `moisture → soil_moisture_pct (%)`, `soilTemp → soil_temperature_c (°C)`.
   - Chuyển tab mã gửi **Python HTTPS** (hoặc **MQTT TLS**): giới thiệu ngắn gọn luồng lấy mẫu đơn điệu tách biệt luồng gửi (PR33) và chờ `SUBACK` kênh `/ack` trước khi phát (PR34), cùng chỉ dẫn **Thay khóa** khi bị `401/403`.
3. Chạy nhanh bộ gửi mẫu 4 giây liên tiếp (đủ ngưỡng ≥ 3 mẫu liên tiếp):
   - A (`Khu A` & `Khu A2`): cùng gửi **`30%`** độ ẩm đất.
   - B (`Khu A` trùng tên): gửi **`70%`** độ ẩm đất.

## Mốc 0:45 – 1:45 · Cùng độ ẩm `30%`, hai kết luận khác nhau & Cách ly tuyệt đối (`/`)
1. Mở **Tổng quan (`/`)** ở **Trình duyệt A**:
   - Chỉ vào hai thẻ cảm biến cạnh nhau: **`Khu A` (`30%` · Cà chua `45–65%`)** báo **Thấp hơn ngưỡng** và mở cảnh báo `DRY_SOIL`; **`Khu A2` (`30%` · Nha đam `20–40%`)** báo **Trong khoảng** (không báo khô).
   - Bấm vào thiết bị để xem biểu đồ chuỗi thời gian theo thời gian thực.
2. Chuyển sang **Trình duyệt B (`/`)**:
   - Cùng tên khu `Khu A` và cùng tên thiết bị `Độ ẩm 01`, nhưng chỉ hiện **`70%`** (**Cao hơn ngưỡng** Nha đam `20–40%`), hoàn toàn **không có `30%` hay `Khu A2` của Anh An**.

## Mốc 1:45 – 2:45 · Hỏi đáp AI theo ngữ cảnh khu, làm rõ câu hỏi mơ hồ & An toàn vận hành
1. Trên **Trình duyệt A**, gõ câu hỏi mơ hồ: **`"Vì sao khu này cần kiểm tra?"`** rồi bấm **Hỏi AI**:
   - Số đo trực tiếp hiện tức thì (< 300 ms) ngay cả khi đang chờ Ollama giải thích.
   - Chỉ ra mục **Cần làm rõ khu trồng**: AI nhận ra tài khoản A có 2 khu (`Khu A`, `Khu A2`) với ngưỡng khác nhau, hỏi làm rõ khu trước khi kết luận, đồng thời tóm tắt đúng đơn vị `%`, giờ đo, khoảng `45–65%` vs `20–40%` và trích dẫn tài liệu riêng của A.
2. Hỏi tiếp câu chỉ rõ khu (**`"Độ ẩm đất ở Khu A hiện tại là bao nhiêu và có cần kiểm tra không?"`**) hoặc bấm **Hủy** nếu đang chờ LLM để chứng minh khả năng hủy tức thì và **Chỉ xem số đo** khi tắt LLM.
3. Chuyển sang **Trình duyệt B**, gõ cùng câu **`"Vì sao khu này cần kiểm tra?"`**:
   - AI trả lời riêng cho `70%` Nha đam (`20–40%`) và sổ tay của Chị Bình — `0` dữ liệu lẫn từ Anh An.

## Mốc 2:45 – 3:00 · Chốt điểm tin cậy & Minh bạch giới hạn
- Nhấn mạnh 3 cam kết an toàn:
  1. **Chỉ khuyến nghị kiểm tra, không tự động bật van/máy bơm** (Human-in-the-Loop).
  2. **Không bịa số liệu** khi dữ liệu cũ 1 giờ trước (`DỮ LIỆU CŨ`), chưa gắn hồ sơ cây, hoặc cảm biến mất mạng.
  3. **Minh bạch phạm vi đã kiểm chứng:** mã Python chạy trực tiếp qua TLS cục bộ, PostgreSQL RLS, 2 tài khoản song song và Ollama cục bộ `qwen2.5:7b` đã chạy thật; phần cứng ESP32 vật lý (`T16`) và bài tải dài 50 trình duyệt/30 phút/8 giờ được đánh dấu rõ là hạng mục cần phần cứng/máy thử riêng.
