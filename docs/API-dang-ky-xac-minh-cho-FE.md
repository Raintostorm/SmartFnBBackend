# API xác minh hồ sơ đăng ký (cho FE)

Tiền tố chung: `/api/v1`. Lỗi có dạng `{ statusCode, code, message, ... }`; FE dựa vào `code`.

## A. Công khai (không cần đăng nhập)

| Method | Đường dẫn | Request | Response |
| --- | --- | --- | --- |
| GET | `/public/service-plans` | không | danh sách gói trả phí đang bán kèm `monthlyPrice` (dùng cho ô chọn gói; không có gói dùng thử) |
| GET | `/registration-applications/requirements` | không | `consentVersion`, `businessTypes`, quy tắc MST, `expectedBranchCount {min,max}`, `documents {required, formats, maxBytes}` |
| POST | `/registration-applications` | multipart (xem dưới) | 201 `{ received: true, message }` (giống nhau cho nộp mới và nộp trùng) |
| GET | `/registration-applications/tracking?token=` | query `token` | trạng thái, thông tin cơ bản, loại minh chứng đã nộp, ghi chú yêu cầu bổ sung (không có file, không có link file) |
| POST | `/registration-applications/tracking/supplement` | multipart: `token` + đúng các file được yêu cầu | hồ sơ trở về `PENDING` |
| POST | `/registration-applications/tracking/cancel` | JSON `{ token }` | hồ sơ `CANCELLED` |
| GET | `/registration-applications/activation?token=` | query | `options { paid, trial }`, `trialAvailable`, `trialUnavailableReason`, `trialDays`, giá gói |
| POST | `/registration-applications/activation/trial` | JSON `{ token }` | kích hoạt dùng thử 14 ngày Basic |
| POST | `/registration-applications/activation/checkout` | như cũ | như cũ |
| POST | `/registration-applications/activation/resend` | JSON `{ token }` | 200 `{ maskedEmail, expiresAt }` — gửi link mới tới email trong hồ sơ (xem "Link kích hoạt hết hạn") |

### Submit (multipart/form-data)
Trường văn bản: `headquartersAddress` (tuỳ chọn, ≤ 500), `businessType` (`ENTERPRISE`|`HOUSEHOLD`), `businessName`, `taxCode`, `representativeName`, `representativeEmail`, `representativePhone`, `requestedPlanId` (gói đang bán, kể cả gói dùng thử), `expectedBranchCount` (tuỳ chọn, 1–100; form web không còn hỏi), `consent` (`true`), `consentVersion` (lấy từ `requirements`). Không còn captcha: không gửi `turnstileToken` (trường lạ bị từ chối 400).
Không còn bước xác minh email bằng OTP và không còn `emailTicket`. Giới hạn: tối đa 5 lần nộp mỗi giờ mỗi IP và 3 lần nộp mỗi giờ mỗi email (chỉ tính khi dữ liệu và file hợp lệ); vượt thì `429 TOO_MANY_REQUESTS`.
Trường file (mỗi loại đúng một file): `BUSINESS_CERT`, `ID_FRONT`, `ID_BACK`. JPG/PNG/PDF, ≤ 5MB.
Đã bỏ `trialRequested`.
Email đã thuộc một tài khoản (BR-139): phản hồi vẫn là 201 như nộp thành công, không tạo hồ sơ; chủ email nhận thư nhắc đăng nhập. FE không cần xử lý riêng.
Mọi lần nộp trả lời không sớm hơn `REGISTRATION_SUBMIT_MIN_MS` (mặc định 2 giây): FE giữ trạng thái đang gửi.

### Mã lỗi công khai
| Mã | HTTP | Ý nghĩa |
| --- | --- | --- |
| `TOO_MANY_REQUESTS` | 429 | Vượt giới hạn IP hoặc email; ở `activation/resend` body có `retryAfterSeconds` |
| `CONSENT_VERSION_MISMATCH` | 400 | Phiên bản đồng ý không khớp |
| `TAX_CODE_INVALID` | 400 | MST sai độ dài theo loại hình |
| `PLAN_INVALID` | 400 | Gói không tồn tại hoặc miễn phí |
| `SUBMIT_CONFLICT` | 409 | Nộp đồng thời, thử lại |
| `DOCUMENT_MISSING` / `DOCUMENT_EMPTY` | 400 | Thiếu file hoặc file rỗng |
| `DOCUMENT_TOO_LARGE` | 413 | > 5MB |
| `DOCUMENT_FORMAT` / `DOCUMENT_UNSAFE` / `DOCUMENT_DIMENSIONS` | 400 | Sai định dạng, PDF có mã chủ động, ảnh quá lớn |
| `DOCUMENT_NOT_REQUESTED` | 400 | Bổ sung loại file không được yêu cầu |
| `INVALID` (tracking) | 404 | Link theo dõi sai hoặc đã được thay bằng link mới hơn |
| `TRACKING_CLOSED` | 410 | Hồ sơ đã ở trạng thái cuối; body có `status` (`ACTIVATED`, `REJECTED`, `CANCELLED`, `EXPIRED`) và `expiredReason` (`NEEDS_INFO_TIMEOUT` | `APPROVAL_TIMEOUT` | `null`). Link không trả dữ liệu nào khác |
| `NOT_NEEDS_INFO` | 409 | Bổ sung khi hồ sơ không ở `NEEDS_INFO` |
| `INVALID` / `EXPIRED` / `APPROVAL_EXPIRED` / `ALREADY_ACTIVATED` / `CANCELLED` (activation) | 404 / 410 / 410 / 409 / 410 | Trạng thái link kích hoạt. `EXPIRED` kèm `maskedEmail`, `canResend`. `APPROVAL_EXPIRED`: quá 30 ngày kể từ khi duyệt, chỉ còn cách nộp hồ sơ mới |
| `LINK_STILL_VALID` / `LINK_ALREADY_RENEWED` / `PAYMENT_CHECK_PENDING` / `PAYMENT_RECORDED` (activation/resend) | 409 | Link còn hạn; link đã được thay bằng link mới hơn; PayOS chưa xác nhận được QR (thử lại sau vài phút); PayOS đã ghi nhận tiền nhưng chưa kích hoạt được (đối soát, liên hệ hỗ trợ). Đã trả và kích hoạt xong thì trả `ALREADY_ACTIVATED` |
| `TRIAL_ALREADY_USED` | 409 | BR-68 |
| `ACCOUNT_INFO_IN_USE` (`activation/checkout`, `activation/trial`) | 409 | BR-113: email hoặc số điện thoại của hồ sơ đã thuộc tài khoản khác; không tạo QR, không bắt đầu dùng thử. |

FE cần dựng route `/registration/track?token=`; email gửi link này.

## B. Nhân viên nền tảng (`/platform-staff`, ADMIN kế thừa; có `/platform-admin` tương ứng cho request-info)

| Method | Đường dẫn | Ghi chú |
| --- | --- | --- |
| GET | `/platform-staff/registration-applications` | danh sách; thêm `NEEDS_INFO`, `CANCELLED`, `EXPIRED` ở bộ lọc trạng thái; `expiredReason=NEEDS_INFO_TIMEOUT|APPROVAL_TIMEOUT` (kèm `status=EXPIRED`) lọc theo nguyên nhân hết hạn |
| GET | `/platform-staff/registration-applications/:id` | chi tiết; có `documents` (metadata), cảnh báo MST trùng, `emailDeliveryStatus` |
| GET | `/platform-staff/registration-applications/:id/documents` | danh sách metadata file |
| POST | `.../:id/documents/:documentId/view-link` | trả `{ url, expiresAt }` hết hạn ≤ 5 phút; ghi `DOCUMENT_VIEWED` |
| POST | `.../:id/request-info` | JSON `{ documentTypes: [...], note }` (note ≥ 3 ký tự) |
| POST | `.../:id/approve` | JSON thêm `checklist { mstActive, businessNameMatches, representativeMatchesId, idCardValid, noDuplicateConcern }`, cả năm phải `true` |
| POST | `.../:id/reject` | như cũ |
| GET | `/platform-staff/registration-applications/awaiting-activation` | thêm `emailDeliveryStatus`, `emailDelivery` (email kích hoạt hoặc email nhắc mới nhất), `approvalExpiresAt`, `approvalExpired` |

Chi tiết hồ sơ có `phoneInUse` (số điện thoại người đại diện đã thuộc một tài khoản; chỉ tính khi `PENDING`/`NEEDS_INFO`).
Mã lỗi: `PHONE_IN_USE` (409 ở `approve`), `EMAIL_IN_USE` (409 ở `approve`: email người đại diện đã có tài khoản, nên Từ chối kèm lý do), `CHECKLIST_INCOMPLETE` (400), `ALREADY_HANDLED` (409, kèm `handledBy`, `status`), `DOCUMENT_NOT_FOUND` (404), `DOCUMENT_DELETED` (410).
Nhật ký hỗ trợ: `supportActions[].actor` có thể `null`; dùng `actorType` (`USER`|`APPLICANT`|`SYSTEM`).

### Link kích hoạt hết hạn
- Link kích hoạt sống 7 ngày kể từ lúc được cấp (duyệt, đổi gói, gửi lại), và không bao giờ quá `approvalExpiresAt` (duyệt + 30 ngày). Chi tiết hồ sơ và danh sách chờ kích hoạt có `approvalExpiresAt`; chi tiết hồ sơ có `expiredReason`.
- Khách mở link hết hạn: `GET activation` → 410 `EXPIRED { maskedEmail, canResend }`. `canResend = false` khi hồ sơ có khoản thanh toán đang đối soát. Nút gọi `POST activation/resend { token }` với đúng token của link hết hạn đó.
- Giới hạn: 1 lần/10 phút và 3 lần/ngày theo hồ sơ, 10 lần/giờ theo IP. 429 có `retryAfterSeconds`.
- `APPROVAL_EXPIRED` (410): hồ sơ đã quá 30 ngày kể từ khi duyệt; trang chỉ nên dẫn tới `/signup`. Nhân viên gửi lại link hoặc đổi gói sau mốc này nhận 409 `APPROVAL_EXPIRED` (chi tiết hồ sơ: `approvalExpiresAt` đã qua).
- `GET tracking` trả thêm `approvalExpiresAt` (chỉ khi hồ sơ `APPROVED`, ngược lại `null`) để trang theo dõi nhắc hạn kích hoạt.
- Nhân viên bấm gửi lại khi link vừa được cấp trong 2 phút gần nhất (bởi khách, nhân viên khác hoặc email nhắc) → 409 `LINK_ALREADY_RENEWED { issuedAt }`, không gửi thêm email. FE tải lại hồ sơ và báo "Vừa có liên kết mới lúc …". Mốc cấp link là `activationIssuedAt`; `firstPeriodQr` ở danh sách chờ kích hoạt chỉ tính QR tạo sau mốc này.
- Email nhắc (template `REGISTRATION_ACTIVATION_REMINDER`) gửi khi link còn ≤ 2 ngày, kèm link mới.
- Hồ sơ `EXPIRED`: `expiredReason` phân biệt `NEEDS_INFO_TIMEOUT` (hết hạn bổ sung) và `APPROVAL_TIMEOUT` (hết hạn duyệt). Nhật ký có `EXPIRE_APPROVAL` (SYSTEM) và `RESEND_ACTIVATION` với `actorType = APPLICANT`.
