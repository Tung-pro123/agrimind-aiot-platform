# SMURF · Theo dõi khu trồng

Người quản lý cần phát hiện khu vực có dữ liệu bất thường, kiểm tra tín hiệu gốc và giao việc cho người phụ trách. Một ví dụ là độ ẩm đất của một khu giảm qua nhiều lần đo. Câu hỏi thực tế là khu nào cần kiểm tra trước và vì sao.

| Vai trò dự kiến | Thao tác | Kết quả cần có |
| --- | --- | --- |
| Người theo dõi | Mở danh sách cảm biến, kiểm tra mã thiết bị, giá trị, thời gian đo | Biết dữ liệu của khu nào còn mới |
| Người quản lý | Mở cảnh báo, đối chiếu lại với lịch sử cảm biến | Xác định căn cứ cần kiểm tra tại hiện trường |
| Người phụ trách khu | Xem kế hoạch và việc cần làm | Xác định đúng khu vực và công việc được giao |

## Phạm vi trình diễn

Dùng simulator trong repo để tạo dữ liệu. Theo dõi một thiết bị từ lúc nhận mẫu tới giao diện. Ghi rõ cảnh báo do dịch vụ nào sinh, đâu là kết quả tính theo quy tắc, đâu là diễn giải bằng mô hình. Nếu chỉ chạy bộ giả lập, ghi rõ nguồn mô phỏng trên slide và trong video.

## Đo kết quả

Ghi thời điểm máy chủ nhận mẫu, thời điểm web hiển thị, mã thiết bị và phiên bản mã nguồn. Đo độ trễ hiển thị và số mẫu xuất hiện đúng thiết bị. Với cảnh báo, so sánh trên dữ liệu đã gắn nhãn độc lập, ghi số lần phát hiện đúng, bỏ sót và báo nhầm. Chỉ công bố kết quả đã đo.
