# 4 · Nghiệm thu quyền riêng tư, 1 Hz và khả năng phục hồi

[Quay về kế hoạch](README.md) · [Danh sách triển khai](03-cong-viec.md)

Tất cả ca bên dưới là kế hoạch chưa chạy cho phiên bản mới. Chỉ thực hiện trên môi trường thử độc lập, có quyền kiểm soát, bằng người dùng và thiết bị tổng hợp. Không dùng dữ liệu cá nhân, khóa thật hoặc tải dịch vụ công cộng. Kiểm thử phần cứng dùng bộ thử với thông tin cấp riêng. Đánh dấu chưa chạy khi thiếu điều kiện.

## Bộ dữ liệu cố định

| Thuộc tính | Người A | Người B |
| --- | --- | --- |
| Chủ, trại, khu | A, FA, ZA | B, FB, ZB |
| Tên thiết bị hiển thị | Độ ẩm 01 | Độ ẩm 01 |
| UUID minh họa | dev-A | dev-B |
| Độ ẩm đất cố định | 30% | 70% |
| Hồ sơ **mẫu** | Cà chua, 45–65% | Nha đam, 20–40% |
| Nhãn trong tài liệu riêng | Mẫu ghi chú A-101 | Mẫu ghi chú B-202 |
| Trình duyệt | Phiên độc lập A | Phiên độc lập B |

Bổ sung khách G chưa đăng nhập, vai trò quản trị nền tảng chưa được cấp quyền trại, trạm thời tiết WX-B và một khu thứ hai của A. Đặt thời điểm kích hoạt hồ sơ trước mốc đo. Đồng bộ đồng hồ, dùng cùng `boot_id` và `seq` ở hai thiết bị khác ID để kiểm tra phạm vi khử trùng.

## Kịch bản người dùng có thể tự chạy sau triển khai

1. Mở hai hồ sơ trình duyệt tách biệt, đăng nhập A và B. Tại mỗi bên vào **Thiết bị → Kết nối thiết bị mới**. Tạo trại, khu và thiết bị theo bảng. Chọn nhịp 1 giây.
2. A chọn HTTPS, B chọn MQTT. Chọn **Ánh xạ dữ liệu**, gán `moisture` vào độ ẩm đất %. Dùng **Gửi thử trên web**. Cả hai kết nối thật vẫn phải hiển thị **Chờ mẫu đầu**.
3. Cấp cấu hình riêng, dùng hai bộ phát thử độc lập. Mỗi bên gửi 60 bản tin, số thứ tự 0–59, một giây một bản tin. Bấm **Đo tần suất**. Chờ hệ thống xử lý xong và đối chiếu biên nhận.
4. A chỉ có 60 mẫu 30%, B chỉ có 60 mẫu 70%. Không có giá trị 50% do trộn hai chủ. Chuyển sang lịch sử và tải lại trang, kết quả giữ nguyên. Đợi đóng cửa sổ theo thời gian sự kiện, dùng đồng hồ thử để đi qua mốc trễ.
5. Mở **Cảnh báo** và **AI**. Với bộ ngưỡng mẫu, A thấp, B cao. Hỏi “Độ ẩm đất hiện tại của tôi là bao nhiêu, đo khi nào, ở khu nào?”. Kiểm tra số đo, thời gian, khu và bằng chứng đúng từng bên. Nếu LLM tắt phải báo trạng thái rõ ràng.
6. Ngắt kết nối B. A tiếp tục nhận dữ liệu. B chuyển chậm rồi mất kết nối. Khi B gửi bù, lịch sử B được bổ sung và mẫu mới nhất không lùi. Đăng xuất A, đăng nhập B trên cùng trình duyệt, không hiển thị lại dữ liệu A.
7. Gỡ thiết bị thử và thu hồi thông tin kết nối sau khi lưu bằng chứng đã che bí mật. Chạy lại với hai giao thức đổi bên.

## Ma trận nghiệm thu tự động và thủ công

| ID | Thiết lập hoặc hành động | Điều kiện đạt |
| --- | --- | --- |
| T00 | Khởi tạo môi trường mới hai lần và chạy test cũ với đồng hồ cố định | Cùng kết quả độc lập cấu hình người phát triển. TS và Python diễn giải cùng fixture giống nhau. Build hai web đạt |
| T01 | Kiểm thử chính sách theo ma trận khách, A, B, quản trị, thiết bị và dịch vụ | Khách không có dữ liệu riêng. Quyền mặc định từ chối khi thiếu ngữ cảnh. Từng vai trò chỉ thực hiện được hành động đã cấp |
| T02 | Chạy repository theo thứ tự A, B, thiếu ngữ cảnh, A qua cùng pool. Tạo hai mã hiển thị giống nhau | Cùng một liên kết DB không giữ quyền cũ. Không có quan hệ khác chủ. Hai thiết bị và hai lịch sử độc lập |
| T03 | Kiểm thử hợp đồng từng dòng trong manifest, gồm danh sách, chi tiết, đếm, sửa, xóa, nhật ký, xuất và tải tệp | A và B nhận đúng tập tài nguyên riêng, không có trường ngoài quyền hay thay đổi dữ liệu chéo. Tài nguyên riêng không xuất hiện trong diễn đàn hoặc cache công cộng |
| T04 | Đăng ký HTTPS, xem trước mapping, gửi 60 mẫu rồi đọc trạng thái và lịch sử | Có 60 ID duy nhất, tên trường, đơn vị và thời gian đúng. Mỗi phản hồi đã lưu đối soát được. Lỗi ánh xạ không tạo mẫu thật |
| T05 | Cấp MQTT, thử ma trận quyền broker trong môi trường thử, thay khóa, vô hiệu hóa và kết nối lại | Chỉ thiết bị được cấp gửi đúng topic và đọc xác nhận riêng. Khóa hết hiệu lực không nhận thêm quyền. Xác nhận ứng dụng khớp biên nhận |
| T06 | Gửi lại cùng mẫu ba lần, dùng cả hai giao thức. Gửi mẫu cùng ID khác giá trị, sau đó sang lượt khởi động mới | Một hàng và một lần tính ban đầu. Xung đột được ghi riêng. Số thứ tự có thể bắt đầu lại ở lượt khởi động mới. Ba bản sao không tạo cảnh báo ba mẫu |
| T07 | Bật mô phỏng bão ở A, gửi thử ở B, chưa bật thiết bị thật | Chỉ đúng không gian thử nhận thay đổi. Không tạo trạng thái online thật, cảnh báo thật, dữ liệu AI thật hoặc tác vụ thật |
| T08 | Cho broker sự kiện ngừng trong môi trường thử rồi phục hồi. Thử trường hợp kho tiếp nhận chưa sẵn sàng | Khi đã lưu, giao diện báo chờ xử lý và tự gửi bù. Khi chưa lưu, trả trạng thái thử lại. Không mất mẫu đã xác nhận và không lặp kết quả |
| T09 | Khởi động lại worker sau khi lưu nhưng trước khi xác nhận tiến độ. Gửi sự kiện sai định dạng trong bộ fixture | Tái dựng đúng cửa sổ sau khởi động. Không tạo thông báo trùng, mẫu lỗi được phân loại, các mẫu tiếp theo vẫn được xử lý |
| T10 | Hai phiên WSS cùng mở. Đổi khu, mất mạng, nối lại, đăng xuất, đổi người dùng và thu hồi quyền | So tập sự kiện nhận ngay tại client thử với tập mong đợi. Không có sự kiện khác chủ kể cả sự kiện giao diện không hiển thị. Không phát thêm sau khi thu hồi có hiệu lực. Tải bù không lặp |
| T11 | Chạy 15 phút với A 30%, B 70%, rồi cả hai 30% trong giai đoạn thử độc lập. Thêm hai khu khác nhau cùng một chủ và hai nhiệt độ đất, không khí | Thống kê 1 phút, trượt 10 phút và 1 giờ tách đúng. Dùng đồng hồ giả lập vượt 1 giờ cho cửa sổ giờ. Cùng 30% thì A thấp và B trong khoảng. Không lẫn nhiệt độ đất với không khí |
| T12 | WX-B đã đăng ký nhận mưa 35 mm/h, gió 18 m/s mỗi giây theo cấu hình thử. Kiểm tra hai mẫu, ba mẫu, lặp lại và trở về bình thường | Hai mẫu chưa kích hoạt, ba mẫu hợp lệ phát một tín hiệu, không yêu cầu mã mô phỏng. Duy trì không tạo hàng loạt cảnh báo. Đủ điều kiện hồi phục thì đóng đúng sự kiện |
| T13 | Đổi tài khoản trên cùng trình duyệt trong lúc còn yêu cầu chờ. Chạy cả trang lịch sử, hồ sơ, tác vụ và thông báo | Không có dữ liệu cũ trong UI, cache hoặc thông báo mới. Kiểm tra cả phản hồi đến trễ, nút quay lại và đóng mở tab |
| T14 | Đổi khu, hồ sơ hoặc chủ tại mốc đã biết. Bổ sung mẫu trước mốc, thiết bị lệch đồng hồ và không có hồ sơ | Mẫu được gắn lịch sử đúng thời điểm hoặc cách ly nếu không chắc chắn. Chủ mới không có lịch sử của chủ cũ. Mốc thời gian sai không làm mất dữ liệu thiết bị khác |
| T15 | Hai trình duyệt ở hai gateway khi triển khai nhiều bản sao. Giới hạn tốc độ nhận ở một trình duyệt | Đúng người nhận được cập nhật trên cả hai gateway. Hàng đợi hữu hạn, trình duyệt chậm có thể đồng bộ lại, cảnh báo xem lại được sau khi tải trang |
| T16 | Làm đủ quy trình bằng thiết bị vật lý. Thử ngắt Wi-Fi 30 giây, khởi động lại thiết bị và thay khóa | Có bằng chứng phần cứng, phiên bản firmware, giao thức, nhịp đo, kết nối lại và số mẫu bù. Ghi chính xác phần mất nếu phần cứng không có bộ đệm |
| T17 | Hai phiên AI, hai tài liệu riêng, cùng câu hỏi, công cụ và cache. Đổi quyền khi job còn chạy. Tắt LLM | Log kiểm thử đã lọc cho thấy chỉ dùng dữ liệu đúng chủ trong truy xuất, prompt, công cụ, trả lời và dẫn nguồn. Không trả kết quả đã mất quyền. LLM dừng không làm ngừng số đo hay cảnh báo |
| T18 | Đo tải và nhịp gửi bù, một chủ có phần lớn thiết bị, đồng thời gọi AI có kiểm soát | Đạt các mục tiêu đã chọn bên dưới, báo riêng độ trễ và số mẫu từng nhóm. Không để một chủ chiếm hết hàng đợi AI hay dung lượng ingest |
| T19 | Migration dữ liệu giả gồm bản ghi rõ chủ, thiếu chủ, đổi chủ và tổng hợp trộn. Chạy lại migration và diễn tập quay lui | Số lượng nguồn bằng tổng đã chuyển, trùng, loại có lý do và cách ly. Không phát thông báo lặp, không tạo quan hệ sai. Phục hồi và đối soát dữ liệu đã nhận sau mốc chuyển |
| T20 | Kiểm thử quy trình sao lưu, khôi phục, yêu cầu xuất hoặc xóa và rà cấu hình phát hành | Khôi phục trong môi trường riêng, kiểm quyền lại, ghi thời gian và điểm phục hồi. Tệp xuất đúng chủ. Dữ liệu hết hạn xử lý cả cache, tài liệu dẫn xuất và chỉ mục. Không có khóa thật trong log hoặc bản bàn giao |

## Ngân sách tải đề xuất

Mỗi thiết bị gửi 1 gói/giây chứa nhiều phép đo. Nhịp lấy mẫu độc lập với số người dùng và số trình duyệt đang mở.

| Mức | Thiết bị | Trình duyệt | Thời gian giữ tải | Gói/giây | Số gói danh nghĩa |
| --- | ---: | ---: | ---: | ---: | ---: |
| Xác minh | 2 | 2 | 1 phút | 2 | 120 |
| Nhỏ | 10 | 5 | 15 phút | 10 | 9.000 |
| Mục tiêu thử đầu | 100 | 50 | 30 phút | 100 | 180.000 |
| Chạy dài | 100 | 50 | 8 giờ | 100 | 2.880.000 |
| Khảo sát mở rộng | 1.000 | 200 | 30 phút | 1.000 | 1.800.000 |

- Với 100 thiết bị liên tục có 8.640.000 mẫu/ngày. Nếu mỗi mẫu chuẩn hóa là 1.000 byte thì riêng nội dung chiếm khoảng 8,64 GB/ngày. Với 1.000 thiết bị là 86,4 GB/ngày. Đo riêng chỉ mục, biên nhận, outbox, WAL, Kafka, bản sao lưu và nén. Không dùng con số nội dung để đặt dung lượng ổ đĩa.
- Giả định thử dung lượng ban đầu là giữ mẫu gốc 7 ngày, thống kê phút 90 ngày, nhật ký chẩn đoán 7 ngày. Chỉ áp dụng xóa tự động sau khi thống nhất chính sách. Tính dung lượng theo mức tăng thực, thời hạn giữ của từng kho, độ trễ dọn và phần dự phòng. Hạn khử trùng dài hơn thời gian gửi bù và phát lại.
- Bắt đầu bằng thử nhỏ, tăng tải dần, dành 5 phút khởi động cho các bài dài và báo riêng. Dùng seed cố định, mỗi trình duyệt xem một khu có tối đa 10 thiết bị ở kịch bản chuẩn. Chạy thêm một khu nhiều người xem, A sở hữu 80% thiết bị và nhiều khu cùng nhịp. Tách lượt toàn HTTPS, toàn MQTT và trộn 50/50.
- So sánh AI tắt, worker AI mô phỏng chậm và AI nội bộ thật với ngân sách đã chốt. Ví dụ 10 yêu cầu tóm tắt/phút trên toàn bài 100 thiết bị, ghi số job gộp, thời gian chờ và chi phí. Không suy ra tải LLM từ số mẫu cảm biến.
- Tăng đến mức khảo sát chỉ khi hạ tầng thử đủ dung lượng. Dừng nếu dữ liệu khác chủ, ổ đĩa sắp đầy, hàng đợi mất kiểm soát hoặc vượt ngân sách. Ghi mức cao nhất thực sự đạt và giới hạn quan sát được.

### Tiêu chí phát hành đề xuất cho 100 thiết bị

| Đại lượng | Cách đo và điều kiện |
| --- | --- |
| Cách ly | 0 bản ghi, sự kiện, tài liệu, trích dẫn hoặc thao tác sai phạm vi trong bộ thử. Một trường hợp sai chặn phát hành |
| Tính đầy đủ | Trong bài ổn định, 100% mẫu hợp lệ dự kiến được ghi đủ sau khi hết tồn. Sau phục hồi, 0 mẫu đã xác nhận bị mất và 0 hiệu ứng nghiệp vụ trùng. Đối chiếu tập ID thay vì chỉ so tổng số |
| Tiếp nhận | Mục tiêu p95 ≤ 500 ms từ máy chủ nhận đến khi ghi bền vững. Ghi riêng thời gian từ thiết bị đến xác nhận ứng dụng |
| Độ mới giao diện | Mục tiêu p95 ≤ 2 giây, p99 ≤ 5 giây từ lúc nhận đến khi trình duyệt hiển thị. Với nhiều mẫu gộp, ghi tỷ lệ mẫu được thay thế và tuổi giá trị mới nhất trên mỗi thiết bị theo giây |
| Cảnh báo nhanh | p95 ≤ 2 giây từ lúc nhận mẫu xác nhận thứ ba đến khi hiện cảnh báo. Ghi riêng thời gian từ mẫu đầu và thời gian chờ đủ điều kiện |
| Phục hồi | Sau gián đoạn 30 giây ở bài thử mục tiêu, xử lý hết tồn trong 120 giây kể từ khi kết nối lại và tải mới vẫn tiếp tục. Đo tình huống mất mạng thiết bị riêng với Kafka tạm dừng |
| Tài nguyên | Không tồn đọng tăng kéo dài ở trạng thái ổn định. Ghi CPU, RAM, độ trễ ghi DB, độ lớn hàng đợi, độ trễ mỗi phân vùng, số lần nối lại, dung lượng tăng và mức dùng theo từng nhóm |
| AI | Có giới hạn job, timeout và trạng thái chờ. Tắt hoặc làm chậm LLM vẫn phải đạt SLO giao diện và cảnh báo. Báo riêng thời gian phản hồi AI trước khi đặt cam kết |

Dùng mốc UTC đã đồng bộ và đồng hồ đơn điệu cho thời lượng cục bộ. Ghi `measured_at → received_at → persisted_at → published_at → processed_at → rendered_at` với cùng ID mẫu. Không tính kết quả timeout thành mẫu nhanh hoặc bỏ im lặng. Báo sai số đồng hồ, p50, p95, p99 và tỷ lệ thất bại. Đánh dấu bài chưa đo nếu thiếu bằng chứng.

## Hồ sơ nghiệm thu

Đặt báo cáo đã loại thông tin nhạy cảm ở `docs/testing/iot-v2/` khi triển khai. Mỗi lượt có mã commit, cấu hình phần cứng, số bản sao, lệnh chạy, seed, mức tải, tập ID kỳ vọng và thực tế, bảng T00–T20, biểu đồ độ trễ, backlog, dung lượng, ảnh hai phiên và biên bản quay lui. Dùng trạng thái **Đạt**, **Lỗi**, **Chưa chạy** hoặc **Không áp dụng có lý do**. Mục chưa chạy liên quan trực tiếp tới quyền riêng tư hoặc tính toàn vẹn chặn bật chức năng tương ứng.
