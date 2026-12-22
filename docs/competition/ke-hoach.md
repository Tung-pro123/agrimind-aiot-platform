# Kế hoạch chuyển sang SMURF và chuẩn bị HUTECH

## 1. Chuyển kho mã tại HutechGotalent

| Bước | Công việc | Kiểm tra hoàn thành |
| --- | --- | --- |
| 1 | Đối chiếu đường dẫn, nhận diện tệp cũ, kiểm tra tiến trình và liên kết thư mục | Phạm vi giới hạn trong thư mục dự án |
| 2 | Clone nhánh main của Tung-pro123/SEAL-Hackathon-Summer-2026-Baseline vào thư mục tạm | HEAD trùng nguồn tại 7fff401722b47f0651f6a2c2f9f75f5deb20f9d7, Git kiểm tra được lịch sử |
| 3 | Xóa mã, thư viện, bản build, cơ sở dữ liệu, cấu hình và tài liệu của ứng dụng trước | Thư mục cũ và tệp sinh ra từ bản chạy cũ được gỡ, không tạo bản lưu |
| 4 | Đưa toàn bộ clone, gồm thư mục Git, ra gốc và gỡ thư mục tạm | Kiểm tra origin, HEAD và các thay đổi cục bộ |
| 5 | Viết README và tài liệu theo nhóm, tạo cấu hình MQTT nội bộ | Kiểm tra đường dẫn tài liệu, danh sách dịch vụ và cấu hình đã hợp nhất |

## 2. Kế hoạch làm sản phẩm

Các mốc dưới đây dùng lịch thi trong thông báo của đội. Hạn và điều kiện dự thi cần đối chiếu với [cổng HUTECH](https://itgottalent.hutech.edu.vn/).

| Mốc | Người phụ trách đề xuất | Việc và tiêu chí nghiệm thu |
| --- | --- | --- |
| 22/12/2026 | Trưởng nhóm | Kiểm tra điều kiện sản phẩm đã thi trước đây, quyền dùng mã nhóm cũ và xác nhận hồ sơ. Ghi đóng góp từng người và đề xuất bảng D. |
| 22–23/12 | Backend | Chạy Compose trên Docker Desktop. Xác nhận broker nhận bản tin từ simulator, Redpanda có dữ liệu mới và API trả đúng mã thiết bị. Lưu log đã loại thông tin truy cập. |
| 23/12 | Frontend | Theo dõi một thiết bị ở trang cảm biến, so giá trị với API, thử tải lại và ngắt simulator. Ghi lỗi dữ liệu cũ, sai nhãn hoặc thiếu thời gian đo. |
| 23–24/12 | Phụ trách AI | Xác định dịch vụ thật sự sinh từng cảnh báo. Chuẩn bị chuỗi bình thường và bất thường có đáp án, xác nhận mô hình hoặc luật được gọi. Ghi riêng kết quả khi thiếu dịch vụ LLM. |
| 24/12 | Cả đội | Chạy lại kịch bản trên máy thi, ghi độ trễ, quay video dự phòng. Nếu phần AI chưa ổn định, ưu tiên sửa luồng dữ liệu và mô tả rõ phần chưa xác minh. |
| 25–31/12 | Trưởng nhóm và QA | Trình bày bán kết, ghi phản biện, ưu tiên lỗi làm sai quyết định và mất dữ liệu. Chạy lại trên bộ tình huống bổ sung. |
| 01–07/01/2027 | Cả đội | Đóng phiên bản demo, rà số liệu và giới hạn, chuẩn bị bản thuyết trình cùng video. Mỗi người tự khởi động và giải thích phần mình làm. |
| 08/01/2027 | Đội dự thi | Nếu vào chung kết, trình diễn cùng bộ dữ liệu đã kiểm chứng, trả lời nguồn dữ liệu và trách nhiệm từng dịch vụ. |

## 3. Điều kiện chốt bản demo

- [ ] Máy thi chạy được từ tài liệu vận hành, có người thứ hai tái hiện thành công.
- [ ] Kiểm tra đường đi của ít nhất một mẫu dữ liệu và một cảnh báo.
- [ ] Có số đo, đầu vào và cách tái hiện. Phân biệt dữ liệu mô phỏng với quan sát thực địa.
- [ ] Đã kiểm tra quyền sử dụng, tên tác giả, cấu hình dịch vụ và các tệp chứa thông tin truy cập trước khi chia sẻ.
