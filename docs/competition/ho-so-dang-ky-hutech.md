# Hồ sơ đăng ký Sơ loại HUTECH IT Got Talent — Dự án AgriMind (Đội SMURF)

> Tệp này được biên soạn khớp trực tiếp với mã nguồn thực tế hiện tại của AgriMind (tính đến commit mới nhất trên nhánh `main`) và chia đúng theo từng mục **2.2 → 2.7A** trên cổng đăng ký HUTECH (mỗi mục văn bản đều dưới giới hạn 15.000 ký tự, sẵn sàng sao chép dán thẳng vào form).

---

## 2.2. Nội dung và ý tưởng

### 1. Bối cảnh và vấn đề thực tiễn
Trong bối cảnh chuyển đổi số ngành nông nghiệp, việc ứng dụng Internet vạn vật (IoT), trí tuệ nhân tạo (AI) và công nghệ xử lý dữ liệu thời gian thực ngày càng đóng vai trò quan trọng trong việc nâng cao hiệu quả canh tác, sử dụng hợp lý tài nguyên nước – điện năng và thích ứng với biến động thời tiết.

Tuy nhiên, quá trình giám sát và ra quyết định tại nông trại vẫn gặp nhiều vướng mắc thực tế:
- Người vận hành phải theo dõi đồng thời nhiều thông số tương quan nhau như độ ẩm đất, nhiệt độ đất, nhiệt độ không khí, độ ẩm không khí, cường độ ánh sáng, độ pH nước, mực nước bồn chứa và tình trạng máy bơm.
- **Một ngưỡng cảnh báo cố định không phù hợp cho mọi loại cây trồng:** Cùng một số đo độ ẩm đất (ví dụ 42%) có thể là thiếu ẩm đối với Cà chua giai đoạn ra hoa (45–65%) hay Xà lách (55–75%), nhưng lại là thừa ẩm, dễ gây thối rễ đối với cây chịu hạn như Nha đam (20–40%). Ngoài ra, nhiệt độ đất và nhiệt độ không khí cần được đánh giá tách biệt thay vì gộp chung.
- Việc tưới tiêu theo lịch cố định dễ gây lãng phí nước hoặc gây úng/khô cục bộ khi thời tiết biến động đột ngột (mưa bão, mưa lớn, nắng nóng).
- Các sự cố thiết bị như máy bơm tiêu thụ điện nhưng lưu lượng nước gần bằng 0, bồn nước sắp cạn hoặc cảm biến ngừng gửi dữ liệu (dữ liệu cũ/mất tín hiệu) khó phát hiện kịp thời nếu chỉ quan sát thủ công.
- Các hệ thống AI tổng quát thường thiếu căn cứ số liệu hoặc dễ suy đoán không kiểm chứng được nếu không liên kết chặt chẽ với cảm biến thực tế và nguồn tài liệu tin cậy.
- Khi gặp tình huống bệnh hại hoặc triệu chứng phức tạp ngoài tài liệu sẵn có, nhà nông thiếu một kênh kết nối trực tiếp với chuyên gia nông nghiệp kèm sẵn dữ liệu môi trường tại thời điểm phát sinh sự cố.

Từ các vấn đề trên, nhóm đặt ra câu hỏi trọng tâm: **Làm thế nào để chuyển hóa luồng dữ liệu cảm biến IoT liên tục thành chẩn đoán sát từng giống cây trồng, đề xuất hành động có căn cứ kiểm chứng được, đồng thời kết nối tri thức AI (RAG) với chuyên gia nông nghiệp trong một vòng lặp khép kín?**

### 2. Ý tưởng đề tài
Nhóm xây dựng **AgriMind**, nền tảng nông nghiệp thông minh tích hợp **IoT thời gian thực**, **Chẩn đoán theo hồ sơ từng loại cây trồng**, **AI đa tác tử (Multi-Agent AI)**, **Trợ lý hỏi đáp tri thức lai (Hybrid RAG)** và **Diễn đàn mạng xã hội Nhà nông – Chuyên gia**.

Ý tưởng cốt lõi của AgriMind xoay quanh **ba trụ cột liên kết chặt chẽ**:

**Trụ cột 1 — Giám sát IoT & Chẩn đoán thích ứng theo từng loại cây trồng:**
Hệ thống thu thập dữ liệu liên tục từ 6 nhóm thiết bị, chuẩn hóa và gom cửa sổ theo thời gian thực, cho phép người quản lý chọn hoặc tùy chỉnh hồ sơ ngưỡng riêng theo từng cây và giai đoạn sinh trưởng (như Cà chua, Xà lách, Nha đam) để cùng một bộ số đo luôn được đánh giá đúng bản chất sinh học.

**Trụ cột 2 — Hệ thống Multi-Agent AI hỗ trợ vận hành có kiểm chứng:**
Thay vì một lời gọi AI đơn lẻ khó kiểm soát, AgriMind phân tách thành các tác tử chuyên biệt theo nguyên tắc **“LLM đề xuất, mã nguồn kiểm soát”**:
- **Router Agent:** Tiếp nhận yêu cầu tiếng Việt, phân loại nhiệm vụ và vùng canh tác.
- **Coordinator Agent:** Điều phối quá trình phân tích, gọi song song các tác tử chuyên môn và tổng hợp kết quả.
- **Field IoT Agent:** Đọc dữ liệu cảm biến và kiểm tra độ mới dữ liệu (`FRESH`, `STALE`, `OFFLINE`) để tránh kết luận trên dữ liệu đã cũ.
- **Agronomy Agent:** Đánh giá nhu cầu nước và xu hướng độ ẩm đất.
- **Resource Agent:** Kiểm tra mực nước bồn chứa, tình trạng máy bơm và nhân sự trực.
- **Action Agent:** Tạo dự thảo kế hoạch tưới tiêu hoặc phiếu kiểm tra thiết bị theo cấu trúc chuẩn.
- **Narrative Agent:** Diễn giải kết quả sang tiếng Việt rõ ràng, gắn kèm các mã tham chiếu bằng chứng (`Evidence Ledger`).

Mọi quyết định quan trọng đều đi qua **Policy Gate** (kiểm tra giới hạn mực bồn, lưu lượng, thời gian), **Independent Verifier** (đọc lại đối chiếu dữ liệu) và cơ chế **Human-in-the-Loop** để người quản lý duyệt trước khi triển khai.

**Trụ cột 3 — Vòng lặp tri thức khép kín giữa Hybrid RAG và Diễn đàn Nhà nông – Chuyên gia:**
- Khi có thắc mắc về kỹ thuật canh tác, độ ẩm, pH hay sự cố thiết bị, nhà nông hỏi trực tiếp **Trợ lý RAG**. Hệ thống truy xuất lai từ cẩm nang nông học, ngữ cảnh cảm biến khu A hiện tại và kho câu trả lời đã được chuyên gia xác thực, luôn kèm trích dẫn đoạn gốc.
- Nếu câu hỏi vượt phạm vi kho tài liệu hiện có, RAG trung thực báo chưa đủ căn cứ và cung cấp nút 1 chạm chuyển câu hỏi lên **Diễn đàn Nhà nông – Chuyên gia**, cho phép đính kèm ảnh thực tế và tự động chụp nhanh toàn bộ thông số 6 cảm biến + hồ sơ cây hiện tại.
- Khi **Chuyên gia nông nghiệp** (tài khoản do Quản trị viên cấp và xác thực) trả lời hoặc khi câu trả lời được chọn làm giải pháp chính thức, **hệ thống tự động lập chỉ mục câu trả lời đó ngược lại vào kho tri thức RAG**, giúp tri thức chuyên môn được tích lũy và phục vụ tức thì cho các nhà nông khác.

### 3. Kịch bản ứng dụng thực tế
- **Kịch bản 1 — Đánh giá theo giống cây & lập kế hoạch tưới:** Tại khu A, cảm biến `SOIL_01` đo độ ẩm đất 42%, `WEATHER_01` đo 30,5°C và ẩm không khí 68%. Với hồ sơ *Cà chua · Ra hoa* (ngưỡng 45–65%), hệ thống chẩn đoán đất đang thiếu ẩm; nhưng nếu chuyển sang hồ sơ *Nha đam · Sinh trưởng* (ngưỡng 20–40%), cùng số đo 42% được cảnh báo thừa ẩm và khuyến nghị không tưới. Khi người quản lý yêu cầu lập kế hoạch tưới, các tác tử phối hợp kiểm tra bồn `TANK_01`, bơm `PUMP_01` và xuất phương án có căn cứ để phê duyệt.
- **Kịch bản 2 — Phát hiện sự cố thiết bị & thời tiết cực đoan:** Khi bơm `PUMP_01` chạy công suất 850 W nhưng lưu lượng 0 L/phút qua 3 mẫu liên tiếp, hệ thống phát cảnh báo `PUMP_FAULT` và hỗ trợ lập phiếu kiểm tra. Tương tự, quy tắc 3 mẫu liên tiếp phân biệt rõ *Mưa bão* (`STORM`: mưa ≥ 30 mm/h và gió ≥ 17 m/s) với *Mưa lớn* (`RAIN`: gió nhẹ).
- **Kịch bản 3 — Vòng lặp hỏi đáp RAG ↔ Chuyên gia:** Nhà nông hỏi RAG về triệu chứng bệnh mới trên lá; khi kho tài liệu chưa đủ căn cứ, người dùng chuyển câu hỏi kèm ảnh chụp và snapshot 6 cảm biến lên Diễn đàn. Chuyên gia đăng nhập xem đầy đủ dữ liệu môi trường lúc xảy ra sự cố, đưa ra hướng dẫn xử lý; ngay sau đó kho RAG tự đồng bộ câu trả lời này kèm đường dẫn trích dẫn về bài viết gốc.

### 4. Mục tiêu của đề tài
- Xây dựng nền tảng quản lý và giám sát nông trại thời gian thực tập trung, phân quyền rõ ràng theo vai trò (Quản trị viên, Chuyên gia nông nghiệp, Quản lý, Kỹ thuật viên, Nhà nông).
- Cho phép cấu hình ngưỡng chẩn đoán riêng theo từng loại cây trồng và giai đoạn sinh trưởng, tách bạch nhiệt độ đất và nhiệt độ không khí.
- Ứng dụng kiến trúc Multi-Agent AI có bằng chứng dữ liệu, kiểm tra giới hạn nghiệp vụ và xác minh độc lập.
- Xây dựng hệ thống Hybrid RAG tiếng Việt kết nối trực tiếp với Diễn đàn Nhà nông – Chuyên gia để tích lũy tri thức thực tiễn và hạn chế AI suy đoán thiếu căn cứ.
- Đóng gói kiến trúc microservices bằng Docker Compose sẵn sàng kiểm thử, mở rộng và tích hợp cảm biến vật lý qua MQTT.

### 5. Phạm vi triển khai hiện tại
Trong giai đoạn dự thi, nhóm triển khai hoàn chỉnh nguyên mẫu chạy trên 11 dịch vụ Docker với bộ mô phỏng 6 nhóm thiết bị IoT (hỗ trợ điều khiển trực tiếp 4 kịch bản sự cố và tạm ngắt nguồn trên giao diện web), hệ thống tài khoản phân quyền 5 vai trò, quản lý hồ sơ cây trồng khu A, Diễn đàn Nhà nông – Chuyên gia có tải ảnh và đính kèm snapshot IoT, cùng động cơ Hybrid RAG tích hợp mô hình ngôn ngữ cục bộ Qwen2.5 7B qua Ollama. Các ngưỡng mẫu và bài minh họa đều được gắn nhãn rõ ràng là dữ liệu phục vụ thử nghiệm phần mềm trước khi hiệu chỉnh trên cảm biến vật lý tại nông trại.

---

## 2.3. Cơ sở lý thuyết và công nghệ sử dụng

### 1. Internet vạn vật và giao thức MQTT trong nông nghiệp thông minh
Hệ thống mô hình hóa 6 nhóm thiết bị nông trại truyền dữ liệu theo mô hình Publish/Subscribe qua giao thức **MQTT** (broker **Eclipse Mosquitto**):
- `SOIL_01`: Độ ẩm đất (%) và nhiệt độ đất (°C).
- `WEATHER_01`: Nhiệt độ không khí (°C), độ ẩm không khí (%), cường độ mưa (mm/h) và tốc độ gió (m/s).
- `PUMP_01`: Lưu lượng nước (L/phút), công suất điện (W) và trạng thái ON/OFF.
- `PH_01`: Độ pH nguồn nước.
- `TANK_01`: Mực nước bồn chứa (%).
- `SUN_01`: Cường độ ánh sáng (lux).

Việc tách biệt nguồn phát dữ liệu (bộ mô phỏng hoặc cảm biến vật lý) với các dịch vụ tiêu thụ qua MQTT giúp dễ dàng thay thế bộ giả lập bằng phần cứng thực tế mà không phải sửa đổi tầng xử lý phía sau.

### 2. Kiến trúc hướng sự kiện (Event-Driven Architecture)
AgriMind sử dụng **Redpanda** (nền tảng truyền tải sự kiện tương thích Apache Kafka, kèm **Redpanda Console** quan sát trực tiếp) làm trục truyền thông trung tâm cho toàn bộ hệ thống. Các luồng sự kiện được phân tách thành các topic chuyên biệt:
- Dữ liệu cảm biến & tổng hợp: `topic_raw`, `topic_p` (cửa sổ phút/trượt), `topic_h` (cửa sổ giờ).
- Cảnh báo & dự báo: `topic_alerts`, `topic_forecasts`.
- Vận hành & Đa tác tử: `topic_agent_events`, `topic_plans`, `topic_tasks`, `topic_notifications`, `topic_verifications`, `topic_irrigation_plans`, `topic_inspection_tasks`, `topic_agent_logs`.

### 3. Xử lý dữ liệu luồng thời gian thực (Stream Processing) và Chẩn đoán theo cây trồng
Dịch vụ `ingestion-stream-engine` (Python) triển khai cầu nối MQTT → Kafka và xử lý luồng với các kỹ thuật:
- **Chuẩn hóa & Watermarking:** Chuẩn hóa mã thiết bị, thời điểm phát sinh (`event_time`) và lọc bản tin trễ quá ngưỡng watermark.
- **Gom cửa sổ thời gian (Window Aggregation):** Hỗ trợ cửa sổ Tumbling 1 phút, Sliding 10 phút và Hourly 1 giờ để tính giá trị trung bình, min, max và xu hướng biến động.
- **Đánh giá động theo hồ sơ cây trồng:** Đọc hồ sơ ngưỡng chia sẻ qua volume `crop-profiles` (`/profiles/zone-a.json`), chỉ áp dụng cho các mẫu đo mới hơn thời điểm đổi hồ sơ (`updatedAt`) và tách riêng `SOIL_01.temperature` (nhiệt độ đất) với `WEATHER_01.temperature` (nhiệt độ không khí).
- **Xác nhận tín hiệu sự cố qua 3 mẫu liên tiếp (`SignalDetector`):** Giảm nhiễu cảnh báo giả cho các kịch bản `STORM`, `RAIN`, `DRY_SOIL` và `PUMP_FAULT`.
- **Đánh giá độ mới dữ liệu (`Data Freshness`):** Phân loại `FRESH` (< 60s), `STALE` (60s–10 phút / > 120s trên giao diện web) và `OFFLINE` (> 10 phút) để kích hoạt chế độ xử lý từng phần (Partial Mode).

### 4. Trí tuệ nhân tạo đa tác tử (Multi-Agent AI) và Cơ chế kiểm chứng
Dịch vụ `agent-core` (FastAPI) tách bạch hai mặt phẳng: **Mặt phẳng Tri giác** (chạy liên tục, không gọi LLM, lưu trạng thái vào `FarmStateStore` và chạy các mô hình định lượng) và **Mặt phẳng Nhận thức** (chạy theo yêu cầu người dùng với máy trạng thái `CREATED → ROUTING → DISPATCHING → ACTING → VERIFYING → COMPLETED/FAILED`).

Các cơ chế kiểm soát độ tin cậy được cưỡng chế trực tiếp trong mã nguồn:
- **Evidence Ledger & Evidence References:** Mọi con số cảm biến được gán mã bằng chứng `EV-*` nhằm ngăn chặn mô hình tự bịa số liệu.
- **Policy Gate (tất định):** Chặn kế hoạch vượt giới hạn mực bồn tối thiểu (20%), lượng nước tối đa hoặc yêu cầu người quản lý phê duyệt (Human-in-the-Loop) khi lượng nước vượt ngưỡng (500 L).
- **Independent Verifier:** Đọc lại và đối chiếu đối tượng hành động trước khi phát sự kiện xác nhận.
- **Circuit Breaker:** Ngắt mạch tự động khi dịch vụ LLM gián đoạn để hệ thống không bị treo.

### 5. Mô hình ngôn ngữ lớn cục bộ (Local LLM) và Structured Output
Hệ thống tích hợp **Qwen2.5 7B** chạy cục bộ qua **Ollama** thông qua giao diện tương thích chuẩn **OpenAI API** (`LLM_PROFILE=local|gemini`, chuyển đổi qua cấu hình môi trường). Kỹ thuật **JSON Schema / Structured Output** đảm bảo đầu ra của LLM đúng định dạng trước khi đi vào bước kiểm tra nghiệp vụ.

### 6. Truy xuất tăng cường tạo sinh lai (Hybrid RAG) cho tiếng Việt
Hệ thống xây dựng động cơ **Hybrid RAG** trực tiếp trong `agent-core` (không cần container Vector DB nặng nề), phù hợp hạ tầng máy tính phổ thông:
- **Chuẩn hóa & Cắt đoạn theo cấu trúc (Heading-aware Chunking):** Hỗ trợ tài liệu `.md`, `.txt`, `.pdf` (`pypdf`), cắt đoạn theo tiêu đề mục có gối đầu (overlap) và tự động tạo bản bỏ dấu tiếng Việt cùng bộ lọc từ dừng (Vietnamese stopwords) giúp câu hỏi có dấu hoặc không dấu đều truy xuất chính xác.
- **Truy xuất lai (Hybrid Retrieval) & Hợp nhất hạng (RRF):** Kết hợp tìm kiếm từ khóa **SQLite FTS5 (BM25)** với **Vector Cosine Similarity** (mặc định TF-IDF đa cấp độ word + char n-grams trên `scikit-learn` cho tốc độ < 50 ms trên CPU, và hỗ trợ chuyển sang **Ollama Embeddings** như `nomic-embed-text` qua cấu hình `RAG_EMBED_MODE=ollama`), hợp nhất kết quả bằng thuật toán **Reciprocal Rank Fusion (RRF)** và ưu tiên nhẹ nguồn trùng giống cây đang trồng hoặc câu trả lời xác thực từ Chuyên gia.
- **Tạo sinh có căn cứ & Chống bịa đặt:** Mọi câu trả lời gắn mã nguồn `[SRC-*]` được kiểm chứng tồn tại trong tập truy xuất; tự động từ chối suy đoán (`insufficient_evidence`) khi không đủ bằng chứng và tự động chuyển về chế độ trích xuất trực tiếp (extractive fallback) nếu LLM cục bộ tạm thời không khả dụng.

### 7. Học máy dự báo, Logic mờ và Bảo mật xác thực (RBAC)
- **Học máy & Logic mờ:** Sử dụng **PyTorch** (mô hình chuỗi thời gian LSTM), **Scikit-Learn** (dự báo nhu cầu nước, phát hiện bất thường) và **Scikit-Fuzzy** (hàm thuộc và luật suy diễn mờ IF–THEN) trong `fuzzy-agent`, `ai-agent` và `agent-core`.
- **Bảo mật phiên & Phân quyền theo vai trò (RBAC):** Sử dụng thuật toán băm mật khẩu **scrypt** kèm salt ngẫu nhiên 16 byte, so sánh khóa an toàn `timingSafeEqual`, cookie phiên `HttpOnly` (`SameSite=Lax`, hiệu lực 12 giờ) được kiểm tra thống nhất trên REST API, SSE và WebSocket; chống tải tệp giả mạo trên Diễn đàn bằng kiểm tra **magic bytes** nhị phân (`JPEG/PNG/WebP`).

### 8. Công nghệ phát triển và triển khai phần mềm
- **Frontend:** Next.js 14 (App Router), React 18, TypeScript, Tailwind CSS, Recharts, Lucide Icons, bộ font tối ưu tiếng Việt `Be Vietnam Pro` & `JetBrains Mono`.
- **Backend:** NestJS 10, Node.js 24 (`node:sqlite` tích hợp, `kafkajs`, `ws`), TypeScript.
- **AI & Stream Services:** Python 3.11, FastAPI, Flask/Gunicorn, OpenAI SDK, Scikit-Learn, PyTorch CPU, Scikit-Fuzzy, PyPDF.
- **Hạ tầng & Kiểm thử:** Docker, Docker Compose (11 dịch vụ, 4 volume dữ liệu bền vững: `agrimind-accounts`, `crop-profiles`, `agrimind-forum`, `agrimind-rag`), Eclipse Mosquitto, Redpanda, SQLite WAL, Pytest, Python `unittest`, Git/GitHub.

---

## 2.4. Chức năng chính của sản phẩm

### 1. Hệ thống Tài khoản, Đăng nhập & Phân quyền theo vai trò (`/login`, `/admin/accounts`, `/profile`)
- Màn hình **Đăng nhập / Đăng ký** toàn màn hình với giao diện hiện đại, hỗ trợ tự đăng ký tài khoản với vai trò **Người dùng (Nhà nông)** (`USER`); mọi vai trò nội bộ khác do Quản trị viên cấp phát.
- **Cổng Quản trị tài khoản chuyên biệt (`/admin/accounts`)** dành riêng cho **Quản trị viên (`ADMIN`)**: cấp tài khoản mới theo vai trò (`Chuyên gia nông nghiệp`, `Quản lý nông trại`, `Kỹ thuật viên`, `Giám sát khu trồng`, `Người dùng`, `Quản trị viên`), tìm kiếm/lọc danh sách, đổi vai trò trực tiếp, đặt lại mật khẩu, khóa/mở khóa (thu hồi phiên lập tức) và xóa tài khoản.
- Tách bạch rõ ràng không gian làm việc: **Admin** tập trung quản trị tài khoản, kiểm duyệt Diễn đàn & kho tri thức; **Chuyên gia (`EXPERT`)** tập trung giải đáp Diễn đàn & quản lý tài liệu RAG; **Nhà nông & nhân sự vận hành** sử dụng đầy đủ bảng điều khiển nông trại, Diễn đàn và RAG.

### 2. Bảng điều khiển tổng quan & Giám sát cảm biến thời gian thực (`/`, `/live-sensors`)
- Theo dõi trực tiếp 6 nhóm thiết bị (`SOIL_01`, `WEATHER_01`, `PUMP_01`, `PH_01`, `TANK_01`, `SUN_01`) qua **WebSocket**, tự động đánh dấu trạng thái trực tuyến, đang tưới, dữ liệu cũ (`STALE` sau 120 giây ngừng cập nhật) hoặc mất tín hiệu.
- Xem lịch sử 25 mẫu gần nhất bằng biểu đồ trực quan, đối chiếu số đo mới nhất với trung bình theo phút, trung bình theo giờ và giá trị dự báo.

### 3. Quản lý hồ sơ cây trồng & Chẩn đoán thích ứng theo từng giống cây (`/crops`)
- Chọn nhanh các hồ sơ mẫu demo (*Cà chua · Ra hoa*, *Xà lách · Phát triển lá*, *Nha đam · Sinh trưởng*) hoặc tùy chỉnh tự do tên cây, giai đoạn sinh trưởng và khoảng ngưỡng cho **độ ẩm đất**, **nhiệt độ không khí** (tách riêng với nhiệt độ đất) và **độ ẩm không khí**.
- Hiển thị **thanh trực quan vị trí số đo hiện tại so với khoảng phù hợp**, gợi ý hành động tức thời và **bảng đối chiếu cùng một bộ số đo qua nhiều loại cây trồng khác nhau**.
- Lưu hồ sơ nguyên tử sang volume dùng chung để `stream-engine` tự động phát cảnh báo theo ngưỡng mới và đồng bộ thời gian thực qua WebSocket.

### 4. Diễn đàn MXH Nhà nông – Chuyên gia (`/community`, `/community/[id]`)
- Nhà nông đăng câu hỏi theo chủ đề (*Tưới tiêu & Độ ẩm*, *Sâu bệnh*, *Dinh dưỡng & pH*, *Thời tiết*, *Kỹ thuật giống*, *Thiết bị IoT*), tải lên tối đa 3 ảnh thực tế và **1 chạm đính kèm bản chụp toàn bộ 6 cảm biến IoT + hồ sơ cây trồng tại thời điểm hỏi**.
- Khi đang gõ tiêu đề câu hỏi mới, hệ thống hiển thị **gợi ý sẵn có từ kho tri thức RAG** giúp tránh hỏi trùng.
- Hỗ trợ tìm kiếm, lọc theo trạng thái (*Chờ chuyên gia*, *Chuyên gia đã trả lời*, *Đã giải quyết*, *Bài của tôi*, *Đã lưu*), thích bài/bình luận, xem ảnh phóng to và cập nhật thời gian thực.
- Câu trả lời của **Chuyên gia nông nghiệp (`EXPERT`)** nổi bật với huy hiệu xác thực **`✓ Chuyên gia nông nghiệp`**; tác giả có thể đánh dấu **Giải pháp được chọn** và hệ thống tự động đồng bộ bài giải đáp này vào kho RAG.

### 5. Trợ lý Hỏi đáp Tri thức lai – Hybrid RAG (`/knowledge` & `ChatPanel`)
- Cho phép nhà nông hỏi đáp thắc mắc bằng tiếng Việt (hỗ trợ cả có dấu và không dấu), bật/tắt tùy chọn **đối chiếu kèm số đo cảm biến khu A hiện tại**, lọc theo nguồn tri thức và chọn chế độ diễn giải AI (LLM) hoặc tra cứu siêu nhanh (< 50 ms).
- Mọi câu trả lời hiển thị rõ **mức độ tin cậy**, **thẻ nguồn trích dẫn `[SRC-*]`** bấm mở đối chiếu đoạn văn bản gốc (kèm đường dẫn về bài viết Chuyên gia trên Diễn đàn nếu trích từ cộng đồng), câu hỏi gợi ý nối tiếp và lưu lịch sử hỏi đáp bền vững theo tài khoản.
- Khi kho tài liệu chưa đủ căn cứ, hệ thống từ chối suy đoán và hiện nút **“Đăng câu hỏi lên Diễn đàn cho Chuyên gia”** tự điền sẵn nội dung.
- **Chuyên gia** và **Quản trị viên** có thể tải thêm tài liệu `.md`, `.txt`, `.pdf` hoặc bấm đồng bộ lại các bài giải đáp từ Diễn đàn trực tiếp ngay trên giao diện.
- Hộp thoại nổi **Trợ lý AgriMind (`ChatPanel`)** tích hợp song song 2 chế độ: **Hỏi tri thức (RAG)** và **Lệnh vận hành (Multi-Agent)** (lập kế hoạch tưới / kiểm tra thiết bị).

### 6. Phân tích cảnh báo, Kế hoạch tưới & Phiếu kiểm tra (`/ai-insights`, `/plans-tasks`)
- Tổng hợp cảnh báo bất thường từ Stream Engine, AI Agent và thông báo hệ thống kèm số liệu căn cứ.
- Quản lý danh sách kế hoạch tưới do Multi-Agent AI đề xuất với nút **Phê duyệt / Từ chối** (Human-in-the-Loop) và bảng **Tác vụ kiểm tra thiết bị** có xác minh đóng phiếu, lưu bền vững trong SQLite và đồng bộ qua Kafka/WebSocket.

### 7. Phòng Mô phỏng IoT tương tác & Kiểm tra kết nối (`/simulation`, `/settings`)
- Giao diện điều khiển bộ mô phỏng trực tiếp 4 kịch bản sự cố (*Mưa bão*, *Mưa lớn đối chứng*, *Hạn hán*, *Lỗi máy bơm*), khôi phục nền và tạm dừng phát bản tin để kiểm chứng cảnh báo 3 mẫu liên tiếp cũng như trạng thái dữ liệu cũ `STALE`.
- Trang chẩn đoán kết nối REST API và WebSocket phục vụ vận hành và trình diễn.

### 8. Trạng thái kiểm thử hiện tại
Toàn bộ 11 dịch vụ Docker vận hành ổn định; nhóm đã hoàn tất kiểm thử tự động các luồng chính: 4 ca kiểm thử xử lý luồng & ngưỡng cây trồng (`test_crops.py`, `test_signals.py`, `test_telemetry.py`), bộ unit test `agent-core` bao gồm 3 ca kiểm thử Hybrid RAG tiếng Việt (`test_rag.py`), build thành công `web-backend` và `web-frontend` (15/15 trang), và kiểm thử tích hợp đầu cuối 10 bước trực tiếp trên Docker cho phân quyền 5 vai trò, tải ảnh magic-byte, vòng lặp Diễn đàn → Chuyên gia → RAG (~34 ms ở chế độ tra cứu nhanh) và cơ chế từ chối câu hỏi ngoài phạm vi. Các luồng Multi-Agent gọi mô hình LLM cục bộ trên toàn bộ kịch bản phức tạp tiếp tục được đánh giá chi tiết về độ trễ và độ chính xác ở giai đoạn tới.

---

## 2.5. Tính sáng tạo và khả năng ứng dụng, thương mại hóa

### 1. Tính sáng tạo của đề tài

**1.1. Chẩn đoán động theo từng giống cây trồng thay vì ngưỡng cứng dùng chung**
AgriMind giải quyết hạn chế phổ biến của nhiều hệ thống IoT cơ bản vốn chỉ đặt một ngưỡng độ ẩm cố định. Cùng một số đo cảm biến, hệ thống cho phép đối chiếu đồng thời qua nhiều hồ sơ giống cây và giai đoạn sinh trưởng khác nhau, tách biệt rõ nhiệt độ đất với nhiệt độ không khí, đồng thời đồng bộ tức thời ngưỡng mới xuống tầng xử lý luồng thời gian thực.

**1.2. Vòng lặp tri thức khép kín kết hợp Hybrid RAG, Diễn đàn Chuyên gia và dữ liệu IoT**
Điểm sáng tạo nổi bật của AgriMind là kết nối liền mạch giữa **AI tra cứu tri thức (RAG)**, **cộng đồng chuyên gia con người** và **cảm biến hiện trường**:
- Câu hỏi trên Diễn đàn được tự động đính kèm bản chụp thông số 6 cảm biến và hồ sơ cây đang áp dụng, xóa bỏ tình trạng mô tả cảm tính khi hỏi chuyên gia.
- Câu trả lời đã được Chuyên gia xác thực hoặc đánh dấu giải pháp chính thức được tự động lập chỉ mục ngược vào kho RAG, giúp kho tri thức “sống” và ngày càng thông minh hơn theo thực tế canh tác địa phương.
- Khi thiếu căn cứ, RAG trung thực từ chối suy đoán và dẫn người dùng chuyển câu hỏi lên Diễn đàn chỉ bằng một thao tác.

**1.3. Kiến trúc AI đa tác tử chuyên biệt với nguyên tắc “LLM đề xuất, mã nguồn kiểm soát”**
Hệ thống kết hợp đồng thời nhiều phương pháp (Multi-Agent LLM cục bộ, Hybrid RAG FTS5 + Vector, học máy dự báo, logic mờ và tập luật nghiệp vụ tất định) nhưng giữ chặt các quyết định an toàn trong mã nguồn thông qua **Evidence Ledger**, **Policy Gate**, **Independent Verifier** và **Human-in-the-Loop**. Cách thiết kế này nâng cao tính minh bạch (Explainable AI) và cho phép triển khai ngay trên phần cứng phổ thông bằng Ollama mà không phụ thuộc hoàn toàn vào dịch vụ đám mây.

**1.4. Phân quyền vai trò thực tế gắn với quy trình vận hành nông trại**
Khác với các nguyên mẫu chỉ có một tài khoản dùng chung, AgriMind tách rõ vai trò **Quản trị viên** (chuyên quản lý tài khoản & kiểm duyệt), **Chuyên gia nông nghiệp** (do Admin cấp quyền xác thực, tránh mạo danh tư vấn), **Nhân sự vận hành** (Quản lý, Kỹ thuật viên) và **Nhà nông** tự đăng ký.

### 2. Khả năng ứng dụng thực tiễn
- **Hộ sản xuất và trang trại vừa & nhỏ:** Theo dõi cảm biến tập trung, đặt ngưỡng phù hợp với cây đang trồng, tra cứu nhanh hướng dẫn qua RAG tiếng Việt và kết nối chuyên gia khi gặp sự cố bất thường.
- **Hợp tác xã nông nghiệp:** Chuẩn hóa quy trình giám sát chung cho nhiều thành viên, chia sẻ kho tri thức đã được kỹ sư nông nghiệp của hợp tác xã kiểm chứng cho toàn bộ xã viên.
- **Doanh nghiệp nông nghiệp công nghệ cao & đơn vị cung cấp thiết bị IoT:** Tích hợp dễ dàng với hạ tầng cảm biến sẵn có nhờ chuẩn MQTT, Redpanda/Kafka và kiến trúc API phân tách.
- **Trường đại học, trung tâm khuyến nông & nghiên cứu:** Làm nền tảng thực hành AIoT, xử lý dữ liệu thời gian thực, Multi-Agent AI và cổng tư vấn khuyến nông số.

### 3. Giá trị kinh tế và xã hội
Khi được kiểm chứng và triển khai tại thực địa, AgriMind hướng đến các giá trị thiết thực:
- Giảm thất thoát nước và điện năng nhờ tưới theo nhu cầu thực của từng loại cây thay vì tưới theo lịch cố định.
- Phát hiện sớm hỏng hóc máy bơm (`PUMP_FAULT`), cạn bồn nước (`TANK_WATER_DEFICIT`) và cảm biến mất tín hiệu (`STALE/OFFLINE`), hạn chế hư hại thiết bị và thiệt hại mùa vụ.
- Rút ngắn khoảng cách tiếp cận chuyên gia nông nghiệp cho nhà nông ở vùng xa thông qua Diễn đàn gắn dữ liệu IoT và kho tri thức RAG tiếng Việt có trích dẫn.
- Góp phần chuẩn hóa, lưu giữ và lan tỏa kinh nghiệm canh tác bền vững trong cộng đồng nông nghiệp số.

### 4. Khả năng thương mại hóa
AgriMind được kiến trúc sẵn theo hướng nền tảng dịch vụ có thể thương mại hóa linh hoạt theo 4 mô hình:
- **Phần mềm dịch vụ (SaaS):** Thuê bao theo số khu trồng/thiết bị và gói tính năng (gói Cơ bản: giám sát cảm biến, hồ sơ cây, Diễn đàn; gói Chuyên nghiệp: Hybrid RAG mở rộng tài liệu riêng, Multi-Agent lập kế hoạch tưới; gói Doanh nghiệp: quản lý đa nông trại, phân quyền tổ chức).
- **Triển khai nội bộ (On-Premise):** Cài đặt trực tiếp trên máy chủ của hợp tác xã hoặc doanh nghiệp nông nghiệp nhờ khả năng chạy LLM và RAG cục bộ, đảm bảo chủ quyền dữ liệu.
- **Cung cấp API phân tích & tri thức nông nghiệp:** Tích hợp tầng chẩn đoán, cảnh báo và RAG vào ứng dụng của các đối tác sản xuất cảm biến/nhà kính.
- **Hợp tác gói phần cứng + phần mềm (Bundle AIoT):** Liên kết nhà cung cấp bộ cảm biến MQTT và van điện từ để triển khai trọn gói cho trang trại.

---

## 2.6. Hướng phát triển trong tương lai

Nhóm định hướng phát triển AgriMind theo **3 giai đoạn cụ thể**, bám sát nguyên tắc kiểm chứng thực tế trước khi mở rộng tự động hóa:

### Giai đoạn 1 — Kiểm chứng toàn diện AI & mở rộng năng lực RAG (1–3 tháng tới)
- **Đánh giá định lượng Multi-Agent & RAG:** Xây dựng bộ kịch bản chuẩn gồm đất khô nhưng bồn gần cạn, máy bơm chạy không tải, cảm biến mất kết nối và bộ 100 câu hỏi nông học có đáp án chuẩn để đo tỷ lệ trả lời đúng căn cứ, tỷ lệ từ chối đúng khi thiếu dữ liệu và độ trễ phản hồi trên máy tính phổ thông.
- **Hoàn thiện đầy đủ các luồng hội thoại Multi-Agent:** Mở rộng bộ playbook của `agent-core` cho truy vấn thống kê lịch sử, xem lại phiên tưới và xuất báo cáo vận hành định kỳ; bổ sung lưu trữ bền vững cho trạng thái xác nhận cảnh báo qua restart.
- **Nâng cấp Embedding ngữ nghĩa tiếng Việt cho RAG:** Thử nghiệm kết hợp thêm mô hình embedding đa ngôn ngữ chạy cục bộ qua Ollama (`bge-m3` hoặc `nomic-embed-text`) song song với FTS5 để nâng cao khả năng hiểu ngữ nghĩa sâu cho các tài liệu PDF chuyên ngành dài.

### Giai đoạn 2 — Thử nghiệm thực địa tại khu trồng mẫu (3–6 tháng tới)
- **Kết nối cảm biến IoT vật lý qua MQTT:** Thay thế dần dữ liệu mô phỏng bằng cảm biến thực (độ ẩm/nhiệt độ đất, trạm thời tiết, lưu lượng kế, đầu đo pH, cảm biến siêu âm bồn nước), đối chiếu hiệu chuẩn với thiết bị tham chiếu.
- **Hiệu chỉnh ngưỡng nông học cùng chuyên gia:** Phối hợp kỹ sư nông nghiệp hiệu chỉnh bộ hồ sơ mẫu theo giống cây, đặc tính thổ nhưỡng và giai đoạn sinh trưởng thực tế; làm giàu kho tri thức RAG từ các ca tư vấn thực địa trên Diễn đàn.
- **Đo lường hiệu quả vận hành đối chứng:** So sánh khu trồng có AgriMind hỗ trợ với quy trình canh tác truyền thống dựa trên các chỉ số đo được: lượng nước tưới trên mỗi mét vuông, điện năng máy bơm, tỷ lệ thời gian độ ẩm đất nằm trong khoảng mục tiêu và số lần cảnh báo sai.

### Giai đoạn 3 — Mở rộng đa trang trại, Thị giác máy tính & Tự động hóa có kiểm soát (6–12 tháng tới)
- **Quản lý đa khu trồng & đa nông trại:** Mở rộng hồ sơ cây trồng và phân quyền chi tiết đến từng khu vực canh tác (Khu A, Khu B, nhà màng 1…), hỗ trợ ứng dụng di động và thông báo đẩy cảnh báo tức thời.
- **Thị giác máy tính hỗ trợ chẩn đoán sâu bệnh từ ảnh Diễn đàn:** Tích hợp mô hình nhận diện bệnh lá từ chính kho ảnh nhà nông tải lên Diễn đàn (có gắn nhãn kiểm chứng bởi Chuyên gia) để gợi ý sớm triệu chứng bệnh hại kèm dữ liệu môi trường.
- **Điều khiển thiết bị tưới tự động có giới hạn an toàn:** Triển khai từng bước từ chế độ người quản lý xác nhận từng lệnh sang tự động hóa trong vùng đã kiểm chứng, luôn kèm giới hạn cứng về lượng nước, thời gian bơm tối đa, cơ chế tự ngắt khi mất tín hiệu cảm biến (`OFFLINE`) hoặc lỗi lưu lượng (`PUMP_FAULT`) và quyền ngắt thủ công ưu tiên tuyệt đối.

---

## 2.7A. Hình ảnh / Ảnh chụp màn hình sản phẩm (5 ảnh nộp cổng HUTECH)

Tất cả 5 ảnh chụp trực tiếp từ nguyên mẫu AgriMind đang chạy trên Docker (độ phân giải `1440×900`, dung lượng `< 2 MB/ảnh`) được lưu tại thư mục `docs/competition/anh-nop-hutech/`:

1. `01-dang-nhap-agrimind.png` — **Màn hình đăng nhập và đăng ký AgriMind** với phân quyền vai trò (Admin quản lý tài khoản, Chuyên gia do Admin cấp và Người dùng tự đăng ký) kèm minh họa chẩn đoán theo từng cây trồng.
2. `02-tong-quan-cam-bien.png` — **Bảng điều khiển Tổng quan nông trại** hiển thị trực tuyến 6 nhóm thiết bị mô phỏng, thẻ đánh giá nhanh theo hồ sơ cây khu A và biểu đồ lịch sử cảm biến thời gian thực.
3. `03-ho-so-cay-trong-chan-doan.png` — **Quản lý hồ sơ cây trồng và chẩn đoán thích ứng** cho phép tùy chỉnh ngưỡng độ ẩm đất, nhiệt độ, độ ẩm không khí và đối chiếu cùng một mẫu đo qua nhiều giống cây (Cà chua, Xà lách, Nha đam).
4. `04-dien-dan-nha-nong-chuyen-gia.png` — **Diễn đàn MXH Nhà nông và Chuyên gia** hiển thị câu hỏi đính kèm bản chụp số đo IoT thực tế, huy hiệu xác thực Chuyên gia nông nghiệp và trạng thái giải quyết vấn đề.
5. `05-hoi-dap-tri-thuc-rag.png` — **Trợ lý Hỏi đáp Tri thức Hybrid RAG** trả lời thắc mắc tiếng Việt kèm ngữ cảnh cảm biến khu A, thẻ nguồn trích dẫn đối chiếu đoạn văn bản gốc từ cẩm nang và bài giải đáp Chuyên gia trên Diễn đàn.
