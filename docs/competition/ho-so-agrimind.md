# AgriMind · Hồ sơ dự thi của đội SMURF

## 2.6. Hướng phát triển trong tương lai

Mục tiêu tiếp theo của AgriMind là giúp người quản lý trả lời ba câu hỏi trước mỗi lần tưới. Khu trồng có cần nước ngay không? Nguồn nước và máy bơm có đáp ứng được không? Dữ liệu nào đủ tin cậy để đưa ra quyết định? Nhóm dự kiến phát triển sản phẩm theo ba giai đoạn.

**Giai đoạn 1. Hoàn thiện và kiểm chứng đề xuất của AI**

Nhóm sẽ kiểm thử toàn bộ quy trình từ khi người dùng nhập yêu cầu bằng tiếng Việt đến khi hệ thống đưa ra phương án để người quản lý duyệt. Mỗi đề xuất tưới sẽ kèm theo số đo liên quan, thời điểm ghi nhận và lý do lựa chọn lượng nước. Khi thiếu dữ liệu quan trọng, hệ thống cần chỉ rõ thông tin còn thiếu và đề nghị kiểm tra trước khi lập kế hoạch.

Nhóm sẽ xây dựng bộ tình huống thử nghiệm gồm đất khô nhưng bồn gần cạn, máy bơm tiêu thụ điện nhưng lưu lượng thấp và cảm biến ngừng cập nhật. Với từng tình huống, nhóm sẽ đánh giá khả năng nhận diện đúng vấn đề, tỷ lệ đề xuất có đủ căn cứ và thời gian phản hồi trên máy tính phổ thông.

**Giai đoạn 2. Thử nghiệm tại một khu trồng thực tế**

Từ nguyên mẫu sử dụng sáu nhóm thiết bị mô phỏng, nhóm dự kiến kết nối cảm biến vật lý qua MQTT, đối chiếu số đo với thiết bị tham chiếu và hiệu chỉnh ngưỡng theo loại cây, đặc tính đất và giai đoạn sinh trưởng. Trong thời gian đầu, người vận hành sẽ xem xét từng đề xuất và ghi lại lý do đồng ý, điều chỉnh hoặc từ chối.

Nhóm sẽ so sánh phương án có AgriMind hỗ trợ với quy trình tưới hiện tại trên các khu trồng có điều kiện tương đồng. Các chỉ số đánh giá gồm lượng nước sử dụng trên mỗi mét vuông, điện năng tiêu thụ, thời gian độ ẩm đất nằm trong khoảng phù hợp và số lần cảnh báo sai. Kết quả này sẽ giúp xác định liệu việc tiết kiệm tài nguyên có đi kèm với việc duy trì điều kiện canh tác phù hợp hay không.

**Giai đoạn 3. Mở rộng vận hành và tự động hóa có kiểm soát**

Sau khi kiểm chứng tại khu trồng thử nghiệm, nhóm sẽ phát triển chức năng quản lý nhiều khu vực, phân quyền cho chủ trang trại và kỹ thuật viên, đồng thời lưu lịch sử từ đề xuất đến kết quả thực hiện. Người dùng có thể nhận cảnh báo trên điện thoại, giao việc kiểm tra thiết bị và theo dõi quá trình xử lý.

Việc kết nối bộ điều khiển tưới sẽ được triển khai theo từng bước. Trước tiên, người quản lý xác nhận từng lệnh. Nhóm chỉ xem xét vận hành tự động trong phạm vi đã kiểm chứng, với giới hạn lượng nước, thời gian chạy, cơ chế dừng khi mất tín hiệu và quyền ngắt thủ công. Sau mỗi lần tưới, hệ thống sẽ đối chiếu lượng nước thực tế và mức thay đổi độ ẩm đất với dự kiến để điều chỉnh các đề xuất tiếp theo.

## 2.7A. Hình ảnh sản phẩm

Ảnh chụp trực tiếp từ nguyên mẫu đang chạy với dữ liệu mô phỏng. Dùng từng dòng dưới đây làm chú thích cho ảnh tương ứng.

1. [Tổng quan nông trại](anh-agrimind/01-tong-quan.png) — AgriMind hiển thị trạng thái sáu nhóm thiết bị mô phỏng và biểu đồ độ ẩm, nhiệt độ đất tại khu A.
2. [Theo dõi máy bơm](anh-agrimind/02-may-bom.png) — Người vận hành đối chiếu lưu lượng nước và công suất điện của máy bơm mô phỏng qua các lần đo gần nhất.
3. [Phân tích và cảnh báo](anh-agrimind/03-phan-tich.png) — AgriMind cảnh báo khi mực nước mô phỏng trong bồn TANK_01 xuống dưới ngưỡng 20% và đề nghị kiểm tra thiết bị.
