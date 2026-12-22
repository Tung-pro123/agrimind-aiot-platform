<div align="center">

# 🌱 AgriMind — Nền tảng AIoT & Trí tuệ Nhân tạo Đa Tác Tử cho Nông nghiệp Thông minh

**Giám sát cảm biến thời gian thực · Chẩn đoán riêng theo từng giống cây · Cổng tích hợp phần cứng BYO-IoT · Multi-Agent AI có kiểm chứng · Diễn đàn Chuyên gia · Kho tri thức Hybrid RAG**

[![Next.js](https://img.shields.io/badge/Frontend-Next.js%2014%20%7C%20React%20%7C%20Tailwind-059669?style=flat-square)](https://nextjs.org/)
[![NestJS](https://img.shields.io/badge/Backend-NestJS%20%7C%20TypeScript%20%7C%20WebSocket-0F766E?style=flat-square)](https://nestjs.com/)
[![Python AI](https://img.shields.io/badge/AI%20Services-Python%20%7C%20FastAPI%20%7C%20PyTorch%20%7C%20Fuzzy-047857?style=flat-square)](https://fastapi.tiangolo.com/)
[![Redpanda](https://img.shields.io/badge/Streaming-Redpanda%20Kafka%20%7C%20MQTT-10B981?style=flat-square)](https://redpanda.com/)
[![Docker](https://img.shields.io/badge/Deploy-Docker%20Compose%20(11%20Services)-0EA5E9?style=flat-square)](https://www.docker.com/)

</div>

---

## 1. Giới thiệu tổng quan

**AgriMind** (phát triển bởi **Đội SMURF**) là nền tảng vận hành nông trại số ứng dụng **Internet vạn vật (IoT)**, **Xử lý luồng sự kiện thời gian thực (Event-Driven Stream Processing)** và **Trí tuệ nhân tạo đa tác tử (Multi-Agent AI)** kết hợp **Kho tri thức Hybrid RAG**.

Thay vì chỉ hiển thị biểu đồ cảm biến đơn lẻ hoặc áp dụng một ngưỡng cố định cho mọi loại cây trồng, AgriMind liên kết xuyên suốt từ **dữ liệu cảm biến thực tế** → **đánh giá theo hồ sơ từng giống cây & giai đoạn sinh trưởng** → **phân tích đa tác tử có căn cứ (Explainable AI)** → **phê duyệt kế hoạch tưới & phiếu kiểm tra (Human-in-the-Loop)** → **kết nối trực tiếp với chuyên gia nông nghiệp & kho tri thức RAG**.

---

## 2. Ảnh chụp giao diện sản phẩm

| Tổng quan nông trại & Cảm biến thời gian thực | Chẩn đoán riêng theo từng hồ sơ cây trồng |
| :---: | :---: |
| ![Tổng quan cảm biến](docs/competition/anh-nop-hutech/02-tong-quan-cam-bien.png) | ![Hồ sơ cây trồng](docs/competition/anh-nop-hutech/03-ho-so-cay-trong-chan-doan.png) |

| Cổng tích hợp IoT tự phục vụ (BYO-IoT Hub) | Kho tri thức Hybrid RAG có trích dẫn nguồn |
| :---: | :---: |
| ![BYO-IoT Hub](docs/images/byo-iot-hub.png) | ![Hỏi đáp RAG](docs/competition/anh-nop-hutech/05-hoi-dap-tri-thuc-rag.png) |

| Diễn đàn Hỏi đáp Nông dân – Chuyên gia | Cổng Quản trị Tài khoản & Phân quyền RBAC |
| :---: | :---: |
| ![Diễn đàn hỏi đáp](docs/competition/anh-nop-hutech/04-dien-dan-nha-nong-chuyen-gia.png) | ![Quản trị tài khoản](docs/competition/anh-nop-hutech/06-quan-ly-tai-khoan-admin.png) |

---

## 3. Các phân hệ chức năng cốt lõi

### 📡 3.1. Giám sát cảm biến thời gian thực & Chẩn đoán theo giống cây
- Theo dõi liên tục **6 nhóm thiết bị mô phỏng chuẩn** (`SOIL_01`, `WEATHER_01`, `PUMP_01`, `PH_01`, `TANK_01`, `SUN_01`) cùng **không giới hạn thiết bị phần cứng người dùng tự tích hợp** qua WebSocket theo thời gian thực.
- **Tách biệt nhiệt độ đất và nhiệt độ không khí**, hỗ trợ đánh giá độ mới dữ liệu (`ONLINE` / `STALE` / `OFFLINE`).
- **Hồ sơ cây trồng (`/crops`)**: cùng một mẫu độ ẩm đất (ví dụ `42%`) sẽ cho kết luận khác nhau tùy giống cây và giai đoạn (*Cà chua · Ra hoa*, *Xà lách · Phát triển lá*, *Dưa lưới*, *Nha đam*, hoặc tự tùy chỉnh ngưỡng).

### 🔌 3.2. Cổng tích hợp IoT tự phục vụ — BYO-IoT Hub (`/settings`)
- Cho phép nhà nông hoặc kỹ thuật viên tự đăng ký cảm biến phần cứng thực tế (**ESP32, Raspberry Pi, Gateway LoRaWAN, PLC**) mà không cần sửa mã nguồn.
- **Bảo mật Device API Key (`agm_...`)**: tạo ngẫu nhiên 256-bit, hiển thị 1 lần duy nhất, lưu mã băm **SHA-256**, giới hạn tần suất (rate limit), hỗ trợ tạm ngưng và xoay khóa tức thì.
- **HTTP Webhook (`POST /api/v1/iot/ingest`) & MQTT Broker**: tích hợp **Field Mapper** ánh xạ linh hoạt tên khóa JSON tự do (hỗ trợ cả khóa lồng dấu chấm như `sensor.t`, `moist`, `rh`) sang schema chuẩn AgriMind rồi đẩy thẳng vào **Kafka `topic_raw`**.
- Tự sinh mã nguồn mẫu (**ESP32 Arduino C++**, **Python**, **cURL**, **MQTT**), đi kèm **Trình bắn thử gói tin thật** và **Nhật ký gói tin Raw → Chuẩn hóa** theo thời gian thực.

### 🤖 3.3. Trí tuệ nhân tạo Đa tác tử có kiểm chứng (`/ai-insights`, `/plans-tasks`)
- Hệ thống **7 tác tử chuyên biệt** (*Router, Coordinator, Field IoT, Agronomy, Resource, Action, Narrative*) phối hợp theo máy trạng thái (State Machine).
- Tích hợp **Evidence Ledger** (truy xuất bằng chứng cảm biến), **Policy Gate** (kiểm tra giới hạn vận hành & an toàn bơm), **Independent Verification** và cơ chế **Human-in-the-Loop** để người quản lý duyệt/từ chối kế hoạch tưới và phiếu kiểm tra thiết bị.
- Kết hợp **Học máy dự báo (PyTorch)** và **Logic mờ (Scikit-Fuzzy)** cho bài toán ưu tiên tưới tiêu.

### 💬 3.4. Diễn đàn Nông dân – Chuyên gia (`/community`)
- Nhà nông đăng câu hỏi kỹ thuật kèm ảnh thực tế (kiểm tra magic bytes PNG/JPEG/WebP) và **1 chạm chụp đính kèm toàn bộ số đo cảm biến + hồ sơ cây trồng hiện tại** để chuyên gia chẩn đoán có căn cứ.
- Tài khoản **Chuyên gia (`EXPERT`)** trả lời với huy hiệu xác thực; câu trả lời được **Chấp nhận là giải pháp chuẩn** sẽ **tự động đồng bộ vào Kho tri thức RAG**.

### 📚 3.5. Kho tri thức Hybrid RAG & Trợ lý Copilot 2 chế độ (`/knowledge`)
- **Truy hồi lai (Hybrid Search)**: kết hợp **SQLite FTS5 BM25** (tối ưu dấu tiếng Việt & thuật ngữ nông nghiệp) + **Vector TF-IDF / Ollama Embeddings** hợp nhất bằng **Reciprocal Rank Fusion (RRF)**.
- Trả lời kèm **trích dẫn nguồn rõ ràng `[SRC-1]`, `[SRC-2]`**, tự đính kèm ngữ cảnh cảm biến trực tiếp của trang trại, hỗ trợ tải tài liệu `.md`/`.txt` mới và tích hợp ngay trong nút Trợ lý nổi 2 chế độ (**Hỏi đáp tri thức RAG** & **Điều phối Multi-Agent**).

### 🔐 3.6. Xác thực & Phân quyền theo vai trò RBAC (`/login`, `/admin/accounts`)
- Mật khẩu băm `scrypt` + Cookie phiên `HttpOnly` (`SameSite=Lax`).
- **Đăng ký công khai** luôn gắn vai trò `USER` (Người dùng nông trại); các vai trò đặc thù (`ADMIN`, `EXPERT`, `MANAGER`, `TECHNICIAN`) do **Quản trị viên** cấp và quản lý tập trung tại `/admin/accounts`.

---

## 4. Kiến trúc hệ thống

```mermaid
flowchart LR
    SIM["IoT Simulator (6 thiết bị mẫu)"] -->|MQTT / Kafka| BUS
    HW["Phần cứng thực tế (ESP32 / RPi / Gateway)"] -->|"POST /api/v1/iot/ingest (X-Device-Key)"| BE
    MQTT["MQTT Broker (Mosquitto)"] -->|mqtt_bridge| BUS

    subgraph Core["Nền tảng Event-Driven & AI Microservices"]
        BUS["Redpanda Kafka (topic_raw / p / h / alerts / plans / tasks)"]
        STREAM["Stream Engine (Python: Watermark, Windowing, Crop Alerts)"]
        DBSAVER["Database Saver (SQLite WAL Time-Series)"]
        AGENT["Agent Core (FastAPI: 7 Multi-Agents + Hybrid RAG)"]
        FUZZY["Fuzzy Agent (Scikit-Fuzzy)"]
        AIA["AI Forecast (PyTorch)"]
    end

    BUS --> STREAM
    STREAM --> BUS
    BUS --> DBSAVER
    BUS --> AGENT
    BUS --> FUZZY
    BUS --> AIA
    BUS <--> BE["NestJS Web Backend (REST API, RBAC, BYO-IoT, Forum, WebSocket)"]
    BE <-->|REST + WebSocket| FE["Next.js 14 Web Control Room (Dashboard, Sensors, BYO-IoT, Forum, RAG)"]
```

---

## 5. Hướng dẫn khởi chạy nhanh (Docker Compose)

### Yêu cầu môi trường
- **Docker Desktop** (hỗ trợ `docker compose` v2)
- Cổng trống cục bộ: `3000`, `8000`, `8100`, `5000`, `8088`, `9092`, `1883`

### Khởi động toàn bộ 11 microservices

```bash
git clone https://github.com/Tung-pro123/agrimind-aiot-platform.git
cd agrimind-aiot-platform

docker compose -f Smurf/docker-compose.yml -f docs/engineering/compose.local.yaml up --build -d
docker compose -f Smurf/docker-compose.yml -f docs/engineering/compose.local.yaml ps
```

### Địa chỉ truy cập các dịch vụ

| Thành phần | Địa chỉ cục bộ | Vai trò |
| --- | --- | --- |
| **Giao diện AgriMind (Next.js)** | `http://localhost:3000` | Bảng điều khiển, Cảm biến, Cây trồng, Kết nối IoT, Diễn đàn, RAG |
| **Web Backend API (NestJS)** | `http://localhost:8000/api/v1/health` | REST API, RBAC, Webhook BYO-IoT, Forum, WebSocket `/ws` |
| **Agent Core & Hybrid RAG** | `http://localhost:8100/health` | Điều phối 7 tác tử AI + máy tìm kiếm Hybrid RAG |
| **Redpanda Console** | `http://localhost:8088` | Quan sát trực quan luồng sự kiện Kafka topics |
| **Fuzzy Logic Agent** | `http://localhost:5000` | Động cơ suy luận mờ Scikit-Fuzzy |

### Dừng hệ thống

```bash
docker compose -f Smurf/docker-compose.yml -f docs/engineering/compose.local.yaml down
```

---

## 6. Tài khoản Demo tạo sẵn theo từng vai trò

Hệ thống tự động khởi tạo 5 tài khoản mẫu để kiểm thử đầy đủ phân quyền RBAC:

| Vai trò | Email đăng nhập | Mật khẩu | Phạm vi chức năng |
| --- | --- | --- | --- |
| **Quản trị viên (`ADMIN`)** | `admin@agrimind.vn` | `Admin@123` | Quản lý tài khoản (`/admin/accounts`), kiểm duyệt Diễn đàn & Kho tri thức RAG |
| **Chuyên gia (`EXPERT`)** | `chuyengia@agrimind.vn` | `Expert@123` | Trả lời chuyên sâu trên Diễn đàn & quản trị Kho tri thức RAG |
| **Nông dân (`USER`)** | `nongdan@agrimind.vn` | `User@123` | Toàn bộ vận hành nông trại, Cảm biến, Cây trồng, Kết nối IoT, Diễn đàn & RAG |
| **Quản lý (`MANAGER`)** | `quanly@agrimind.vn` | `Manager@123` | Vận hành nông trại, phê duyệt kế hoạch tưới & quản lý phiếu công việc |
| **Kỹ thuật viên (`TECHNICIAN`)** | `kythuat@agrimind.vn` | `Tech@123` | Giám sát cảm biến, tích hợp phần cứng IoT & xác minh thiết bị |

---

## 7. Thử nghiệm nhanh Cổng tích hợp BYO-IoT

1. Đăng nhập bằng tài khoản `nongdan@agrimind.vn` / `User@123` và mở **Kết nối IoT** (`http://localhost:3000/settings`).
2. Bấm **Điền nhanh mẫu → ESP32 Đất**, sau đó bấm **Đăng ký thiết bị & cấp API Key** để nhận khóa bí mật `agm_...`.
3. Gửi dữ liệu thật từ ESP32, Raspberry Pi hoặc terminal:

```bash
curl -X POST "http://localhost:8000/api/v1/iot/ingest" \
  -H "Content-Type: application/json" \
  -H "X-Device-Key: <API_KEY_CUA_BAN>" \
  -d '{"moist": 39.4, "temp": 27.6}'
```

Dữ liệu thô sẽ được tự động ánh xạ sang `soil_moisture` và `temperature`, phát vào Kafka `topic_raw`, lưu vào lịch sử SQLite và hiển thị trực tiếp trên **Tổng quan** & **Cảm biến**.

---

## 8. Cấu trúc thư mục chính

```text
agrimind-aiot-platform/
├── Smurf/
│   ├── docker-compose.yml                # Khai báo 11 microservices & persistent volumes
│   ├── simulator/                        # Bộ mô phỏng 6 nhóm thiết bị cảm biến & bơm
│   └── services/
│       ├── web-frontend/                 # Next.js 14 + Tailwind CSS Control Room UI
│       ├── web-backend/                  # NestJS API, Auth RBAC, BYO-IoT Hub, Forum, RAG Proxy
│       ├── ingestion-stream-engine/      # Python Stream Engine (Watermark, Windowing, Crop Alerts)
│       ├── agent-core/                   # Multi-Agent Orchestrator + Hybrid RAG Engine + Knowledge Base
│       ├── database-saver/               # Kafka -> SQLite WAL Time-Series Persistence
│       ├── ai-agent/                     # PyTorch Forecast & Anomaly Detection
│       └── fuzzy-agent/                  # Scikit-Fuzzy Irrigation Priority Engine
└── docs/
    ├── README.md                         # Mục lục tài liệu kỹ thuật
    ├── engineering/                      # Compose cục bộ & hướng dẫn vận hành
    └── competition/                      # Hồ sơ & ảnh chụp sản phẩm dự thi HUTECH
```

---

## 9. Tài liệu tham khảo thêm

- [Mục lục tài liệu kỹ thuật](docs/README.md)
- [Kiến trúc phần mềm hệ thống](Smurf/software_architecture.md)
- [Hồ sơ giới thiệu sản phẩm AgriMind](docs/competition/ho-so-dang-ky-hutech.md)
