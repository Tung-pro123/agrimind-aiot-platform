# 1 · Kiến trúc đích và hợp đồng dữ liệu

[Quay về kế hoạch](README.md) · [Quy trình kết nối](02-ket-noi.md)

## Luồng một mẫu

```mermaid
flowchart TD
    A["Thiết bị A và B"] -->|"MQTT qua TLS"| M["Mosquitto · quyền riêng từng thiết bị"]
    M --> B["Bridge · nhận trên topic đã cấp"]
    B -->|"Kênh nội bộ đã xác thực"| I["NestJS · tiếp nhận chung"]
    A -->|"HTTPS"| I
    UI["Trình duyệt"] -->|"HTTPS · phiên đăng nhập"| API["NestJS · quyền theo tài nguyên"]
    API --> REG[("Đăng ký thiết bị, khu, vụ, quyền")]
    REG --> I
    I --> DB[("PostgreSQL · mẫu gốc và outbox")]
    DB --> PUB["Worker gửi lại có kiểm soát"]
    PUB --> K["Redpanda · telemetry.raw.v2"]
    K --> L["Trạng thái mới nhất"]
    K --> P["Python · quy tắc nhanh theo thiết bị"]
    K --> Z["Gom theo khu và cửa sổ thời gian"]
    P --> E["Cảnh báo, thống kê và sự kiện"]
    Z --> E
    E --> F["Hàng đợi dự báo, AI và RAG"]
    F --> S[("Kết quả có phạm vi sở hữu")]
    E --> S
    L --> S
    S --> API
    API -->|"REST và WSS theo quyền"| UI
    DB -->|"Lịch sử đã xác nhận"| API
```

Các ô thể hiện trách nhiệm. Bản đầu chạy một NestJS với module tiếp nhận và worker gửi outbox, một gateway WebSocket, worker Python hiện có. Dùng chung PostgreSQL với các bảng và tài khoản dịch vụ tách quyền. Chỉ tách tiến trình khi có kết quả đo. Không tạo đường gửi trực tiếp từ trình duyệt vào Kafka hay kho AI.

**Ví dụ** — Trạm A và trạm B cùng mang nhãn `SOIL_01`. Hệ thống cấp hai ID nội bộ khác nhau. Máy chủ dùng danh tính thiết bị để tra đúng chủ, trại và khu. Kafka có thể chứa cả hai bản tin trong cùng một phân vùng. Worker giữ hai trạng thái độc lập. Chỉ kết nối được cấp quyền xem A nhận bản tin của A. Khóa phân vùng phục vụ thứ tự xử lý, quyền đọc do các dịch vụ kiểm soát. Xem [cách Apache Kafka phân phối sự kiện theo khóa](https://kafka.apache.org/40/getting-started/introduction/) và [hướng dẫn cách ly khách hàng của OWASP](https://cheatsheetseries.owasp.org/cheatsheets/Multi_Tenant_Security_Cheat_Sheet.html).

## Ranh giới quyền

| Chủ thể | Được phép trong bản đầu | Giới hạn |
| --- | --- | --- |
| Khách chưa đăng nhập | Đăng nhập, đăng ký nếu mở, nội dung công khai được duyệt | Không có metadata, số đếm, tài liệu hay luồng dữ liệu riêng |
| Chủ tài khoản | Quản lý trại, khu, thiết bị, khóa, số đo, hồ sơ, cảnh báo và tác vụ của mình | Kiểm tra quyền phía máy chủ cho từng đối tượng và hành động |
| Tài khoản khác, chuyên gia, quản trị nền tảng | Chức năng công cộng hoặc quản trị được cấp rõ ràng | Vai trò hệ thống không tự cấp quyền xem dữ liệu nông trại. Chưa hỗ trợ chia sẻ thì từ chối |
| Thiết bị | Gửi mẫu cho đúng đăng ký đang hoạt động, nhận xác nhận của chính nó | Không có quyền phiên web, đọc lịch sử, đăng ký thiết bị khác hoặc phát lệnh |
| Simulator và trình gửi thử | Không gian thử của người đang dùng | Không ghi vào dữ liệu thật, huấn luyện, cảnh báo thật hoặc tác vụ vận hành |
| Dịch vụ nội bộ | Đọc và ghi các loại sự kiện cần cho chức năng của mình | Danh tính dịch vụ riêng, quyền tối thiểu và nhật ký thay đổi |

**Quy tắc dùng xuyên suốt**

1. Máy chủ dựng phạm vi từ phiên hợp lệ hoặc thông tin xác thực thiết bị. Kiểm tra chủ sở hữu và quan hệ trại → khu → thiết bị. Các ID đầu vào chỉ là yêu cầu chọn tài nguyên. Từ chối nếu thiếu phạm vi, tài nguyên đã ngừng, quyền đã thay đổi hoặc quan hệ không khớp.
2. Áp dụng cho danh sách, chi tiết, thống kê, lịch sử, tìm kiếm, tải tệp, báo cáo, sự kiện đẩy, thông báo, công cụ AI, tác vụ nền và kết quả được lưu. Đầu ra chỉ chứa trường cần hiển thị. Chỉ đưa thông tin được người dùng chủ động công khai lên diễn đàn.
3. Phiên web dùng cookie bảo vệ, kiểm tra nguồn truy cập và chống yêu cầu thay đổi ngoài ý muốn. Kiểm tra phiên khi mở WSS, khi đăng ký luồng và trước khi phát theo phiên bản quyền. Thu hồi quyền phải ngừng phát và xóa đăng ký cũ. Tham khảo [OWASP WebSocket Security](https://cheatsheetseries.owasp.org/cheatsheets/WebSocket_Security_Cheat_Sheet.html).
4. Mặc định đóng truy cập riêng khi dịch vụ quyền không hoạt động. Phân tách môi trường demo, thử và thật bằng cấu hình máy chủ và danh tính nguồn. Tất cả khóa bộ nhớ đệm, kho tệp, trạng thái và truy vấn đưa vào phạm vi liên quan. Giới hạn tuổi dữ liệu đệm, làm mới khi đổi quyền và đăng xuất.
5. Ngoài mạng nội bộ chỉ cung cấp HTTPS/WSS và MQTT qua TLS nếu đã cấu hình. Cô lập dịch vụ lưu trữ, Redpanda, console, simulator và AI. Tách cấu hình thử cục bộ khỏi triển khai thật. Quản lý bí mật ngoài repo, thay khóa định kỳ, loại bỏ bí mật và nội dung nhạy cảm khỏi log, trace, URL, ảnh và mã mẫu.

## Mô hình dữ liệu tối thiểu

| Nhóm bảng đích | Trường và bất biến |
| --- | --- |
| `tenants, memberships` | Một chủ sở hữu cho mỗi không gian trong bản đầu. Liên kết tài khoản hiện có, trạng thái, phiên bản quyền, thời điểm thu hồi. Không tự mời hoặc chia sẻ |
| `farms, zones, crop_cycles, crop_profiles` | Khóa ghép có tenant. Khu thuộc đúng trại. Vụ và ngưỡng theo thời gian hiệu lực, giai đoạn, đơn vị và phiên bản. Một thời điểm chỉ chọn một hồ sơ cho mỗi ngữ cảnh theo dõi |
| `devices, device_bindings, metric_mappings` | UUID bất biến, mã hiển thị duy nhất trong trại, loại cảm biến, nhịp gửi, môi trường, tình trạng và phiên bản ánh xạ. Lưu lịch sử gán khu, cấm chồng thời gian. Hỗ trợ trạm thời tiết nhiều khu qua liên kết rõ ràng trong cùng trại |
| `device_credentials` | ID khóa, loại giao thức, thông tin kiểm chứng an toàn, ngày cấp, hạn dùng, thu hồi, lần dùng cuối. Chỉ hiển thị bí mật khi tạo hoặc cấp lại |
| `ingest_receipts, telemetry_raw, outbox` | Biên nhận duy nhất cho tenant, nguồn, thiết bị, lần khởi động và số thứ tự. Mẫu gốc chuẩn hóa và việc phát Kafka được ghi cùng giao dịch. Giữ biên nhận lâu hơn mọi thời hạn gửi lại |
| `latest, windows, alerts, forecasts` | Mọi hàng có phạm vi, thời gian nguồn, phiên bản phép tính. Cảnh báo có bằng chứng, trạng thái, người xác nhận. Chỉ cập nhật latest khi mẫu mới hơn |
| `plans, tasks, agent_runs, chat_sessions, documents, chunks, notifications` | Các liên kết cùng tenant, giới hạn người nhận và khu. Bộ nhớ hội thoại và kết quả riêng theo chủ, phiên, nguồn và trại |
| `audit_events, rejected_events` | Ghi thao tác quản trị, trạng thái và mã lý do tối thiểu. Bản tin chưa xác định chủ vào vùng cách ly vận hành, không phân phối cho người dùng |

Mọi bảng dữ liệu riêng có `tenant_id NOT NULL` và khóa ngoại ghép bảo đảm trại, khu và thiết bị cùng chủ. Truy vấn lịch sử có chỉ mục theo tenant, nguồn, thiết bị và thời gian. Bảng mẫu gốc có thể phân vùng theo ngày, dùng bảng biên nhận riêng để giữ tính duy nhất khi gửi lại qua ranh giới ngày. Xóa, xuất, sao lưu và phục hồi phải giữ nguyên phạm vi.

Dùng chính sách theo hàng của PostgreSQL làm lớp bổ sung. Tài khoản ứng dụng không sở hữu bảng, không có đặc quyền bỏ qua chính sách. Thiết lập ngữ cảnh ở phạm vi giao dịch khi dùng connection pool, từ chối khi thiếu, kiểm thử tái sử dụng kết nối giữa A và B. Tách quyền migration, worker và tài khoản truy vấn web. Xem [PostgreSQL Row Security Policies](https://www.postgresql.org/docs/current/ddl-rowsecurity.html).

## Hợp đồng sự kiện phiên bản 2

Ví dụ rút gọn dùng định danh minh họa. Các trường sở hữu, nguồn, ánh xạ và thời điểm nhận do máy chủ tạo. Một thiết bị nhiều khu sinh sự kiện dẫn xuất theo từng liên kết hợp lệ sau khi lưu một mẫu gốc.

```json
{
  "schema_version": 2,
  "event_id": "evt-A-00042",
  "tenant_id": "tenant-A",
  "farm_id": "farm-A",
  "zone_id": "zone-A",
  "device_id": "dev-A",
  "binding_version": 3,
  "mapping_version": 2,
  "source": "live",
  "transport": "mqtt",
  "boot_id": "boot-07",
  "seq": 42,
  "event_time": "2026-12-23T08:00:00.000Z",
  "received_at": "2026-12-23T08:00:00.240Z",
  "metrics": {"soil_moisture_pct": 30.0, "soil_temperature_c": 24.5},
  "quality": "valid"
}
```

- Dùng JSON Schema chung cho TypeScript và Python, có bộ mẫu hợp lệ và bị từ chối. Thời gian UTC có múi giờ. Chỉ nhận số hữu hạn, tên chỉ số theo danh mục, đơn vị đã quy đổi và phạm vi kỹ thuật hợp lệ. Chỉ số vượt ngưỡng canh tác vẫn là dữ liệu hợp lệ. Không biến giá trị thiếu thành số 0.
- Thiết bị giữ `boot_id` duy nhất qua một lần khởi động, `seq` tăng dần trong lần đó. Gửi lại dùng nguyên định danh kể cả khi đổi giao thức. Nếu cùng định danh nhưng nội dung khác, đánh dấu xung đột và giữ bản đã ghi. Thiết bị cũ thiếu ID ổn định cần gateway bổ sung tại nguồn trước lần gửi đầu.
- Giao dịch tiếp nhận kiểm tra trạng thái và phiên bản gán thiết bị, ghi biên nhận, mẫu và outbox rồi mới xác nhận. Khi giao dịch thất bại, máy chủ báo chưa lưu. Khi Kafka tạm dừng, UI ghi rõ đã lưu, đang chờ xử lý. Giới hạn dung lượng hàng đợi và áp lực ghi. Báo bận trước khi nhận thêm nếu không đủ chỗ.
- Worker phát lại outbox có giới hạn, giãn cách và theo dõi tuổi bản tin. Chỉ đánh dấu đã phát sau xác nhận Kafka. Bảo toàn thứ tự theo thiết bị hoặc xử lý khoảng trống theo `seq`. Consumer có thể nhận lại một sự kiện. Khử trùng trước khi đếm, lưu kết quả và mốc xử lý bền vững trước khi xác nhận tiến độ. Sử dụng ID riêng cho từng kết quả dẫn xuất.
- `database-saver` phiên bản mới chỉ ghi các kết quả dẫn xuất mà nó phụ trách. Tránh ghi mẫu gốc lần hai. Với consumer có trạng thái, lưu checkpoint gắn với offset hoặc tái dựng từ dữ liệu đã lưu từ trước cửa sổ dài nhất và khoảng trễ. Không phát lại thông báo đã gửi.
- Thay thiết bị sang khu khác phải giữ lịch sử gán theo thời gian đo. Chuyển chủ cần hủy đăng ký cũ, thu hồi khóa và cấp ID mới, không chuyển lịch sử. Mẫu không xác định được giai đoạn gán đưa vào vùng chờ xử lý.

## Luồng theo giây, thống kê và AI

| Đầu ra | Cách xử lý |
| --- | --- |
| `telemetry.raw.v2` | Khóa phân vùng theo tenant, nguồn và UUID thiết bị. Mỗi chức năng có nhóm consumer riêng. Các bản sao cùng chức năng chia việc. Chọn số phân vùng qua đo tải |
| `telemetry.zone.v2` | Đổi khóa theo tenant, nguồn, trại và khu trước khi gom. Một thiết bị dùng chung chỉ đóng góp một lần cho mỗi khu đã gán. Không lấy trung bình trực tiếp các cảm biến khác tần suất |
| `telemetry.windows.v2` | Cửa sổ 1 phút, 10 phút trượt mỗi 60 giây, 1 giờ. Tách loại chỉ số, đơn vị, vụ và hồ sơ. Tổng hợp theo thiết bị trước khi gộp theo khu. Lưu số mẫu, độ phủ và độ mới |
| `alerts.v2` | Quy tắc nhanh chạy mỗi mẫu hợp lệ, độc lập mô hình. Cấu hình số lần xác nhận, khoảng cách tối đa, ngưỡng hồi phục và thời gian tránh lặp. Một sự kiện đang diễn ra có một trạng thái mở, cập nhật, đóng |
| `ai.jobs.v2, ai.results.v2` | Dự báo hoặc Fuzzy dùng thống kê đã xác định khu. LLM nhận câu hỏi, thay đổi quan trọng hoặc bản tóm tắt theo lịch. Mọi yêu cầu và phản hồi có ID công việc, phạm vi, phiên bản dữ liệu và nguồn bằng chứng |
| Web thời gian thực | REST tải ảnh chụp có mốc, WSS nhận các thay đổi tiếp theo. Dùng mốc theo luồng được cấp quyền để nhận bù hoặc tải lại ảnh chụp nếu mất đoạn. Đồ thị gom cập nhật tối đa một lần mỗi giây. Cảnh báo ưu tiên và có lịch sử riêng |

**Thời gian sự kiện** — Đặt mốc theo luồng, xử lý thiết bị tạm im lặng, giới hạn đồng hồ đi trước và khoảng trễ cấu hình được. Mẫu bù được lưu lịch sử và tính lại thống kê nếu còn trong hạn. Mẫu cũ không đổi trạng thái trực tiếp, không tạo cảnh báo khẩn như vừa xảy ra. Hiển thị thiếu dữ liệu khi chưa đủ mẫu. Tránh quét lại toàn bộ dữ liệu mỗi giây, giữ bộ đệm hữu hạn và thống kê tăng dần.

**Nhiều bản sao web** — Với một gateway, phát vào danh sách kết nối đã kiểm tra quyền. Trước khi nhân bản cần có cơ chế phân phối tới mọi gateway có người xem tương ứng, ví dụ một dịch vụ đọc Kafka và chuyển qua Redis Pub/Sub theo phạm vi. Các gateway cùng một nhóm consumer có thể chỉ một gateway nhận bản tin. Dùng REST bù sau gián đoạn, không dựa vào Pub/Sub để lưu lịch sử. Gộp giá trị mới nhất cho trình duyệt chậm, chặn hàng đợi vô hạn và đồng bộ lại nếu quá tải.

**AI và quyền riêng tư** — Hàng đợi theo hạn mức công bằng từng chủ, gộp việc trùng, giới hạn song song, chi phí, timeout và số lần thử lại. Tách kho tri thức công khai đã duyệt khỏi tài liệu riêng. Lọc quyền trước truy xuất vector, kiểm tra tài liệu dẫn nguồn và quyền khi trả kết quả. Máy chủ gắn phạm vi cho từng công cụ, cấm mô hình tự quyết định quyền hoặc phát lệnh thiết bị. Tách cache, lịch sử, log và bản tóm tắt. Mặc định dùng xử lý nội bộ cho dữ liệu riêng, chỉ dùng nhà cung cấp ngoài khi đã cho phép, tối thiểu hóa dữ liệu. Khi thiếu dữ liệu hoặc AI lỗi, trả trạng thái rõ ràng và giữ chức năng theo dõi.
