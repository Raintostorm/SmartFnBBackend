# API xác minh hồ sơ đăng ký (cho FE)

Tiền tố chung: `/api/v1`. Lỗi có dạng `{ statusCode, code, message, ... }`; FE dựa vào `code`.

## A. Công khai (không cần đăng nhập)

| Method | Đường dẫn | Request | Response |
| --- | --- | --- | --- |
| GET | `/public/service-plans` | không | danh sách gói trả phí đang bán kèm `monthlyPrice` (dùng cho ô chọn gói; không có gói dùng thử) |
| GET | `/registration-applications/requirements` | không | `consentVersion`, `businessTypes`, quy tắc MST, `expectedBranchCount {min,max}`, `documents {required, formats, maxBytes}`, `otp {length, expiresInSeconds, resendAfterSeconds}` |
| POST | `/registration-applications/otp/send` | JSON `{ email, turnstileToken }` (token Turnstile bắt buộc ở production; mỗi token chỉ dùng một lần, nên làm mới widget trước khi nộp hồ sơ) | luôn `{ sent: true, resendAfterSeconds: 60, expiresInSeconds: 600 }` |
| POST | `/registration-applications/otp/verify` | JSON `{ email, code }` | `{ ticket, expiresAt }` (vé 30 phút, dùng một lần) |
| POST | `/registration-applications` | multipart (xem dưới) | 201 `{ received: true, message }` (giống nhau cho nộp mới và nộp trùng) |
| GET | `/registration-applications/tracking?token=` | query `token` | trạng thái, thông tin cơ bản, loại minh chứng đã nộp, ghi chú yêu cầu bổ sung (không có file, không có link file) |
| POST | `/registration-applications/tracking/supplement` | multipart: `token` + đúng các file được yêu cầu | hồ sơ trở về `PENDING` |
| POST | `/registration-applications/tracking/cancel` | JSON `{ token }` | hồ sơ `CANCELLED` |
| GET | `/registration-applications/activation?token=` | query | `options { paid, trial }`, `trialAvailable`, `trialUnavailableReason`, `trialDays`, giá gói |
| POST | `/registration-applications/activation/trial` | JSON `{ token }` | kích hoạt dùng thử 14 ngày Basic |
| POST | `/registration-applications/activation/checkout` | như cũ | như cũ |

### Submit (multipart/form-data)
Trường văn bản: `headquartersAddress` (tuỳ chọn, ≤ 500), `businessType` (`ENTERPRISE`|`HOUSEHOLD`), `businessName`, `taxCode`, `representativeName`, `representativeEmail`, `representativePhone`, `requestedPlanId` (gói trả phí), `expectedBranchCount` (1–100), `consent` (`true`), `consentVersion` (lấy từ `requirements`), `emailTicket`, `turnstileToken`.
Trường file (mỗi loại đúng một file): `BUSINESS_CERT`, `ID_FRONT`, `ID_BACK`. JPG/PNG/PDF, ≤ 5MB.
Đã bỏ `trialRequested`.

### Mã lỗi công khai
| Mã | HTTP | Ý nghĩa |
| --- | --- | --- |
| `OTP_INVALID` | 400 | OTP sai, hết hạn hoặc đã bị khoá (không phân biệt) |
| `TOO_MANY_REQUESTS` | 429 | Vượt giới hạn IP hoặc email |
| `CAPTCHA_FAILED` / `CAPTCHA_UNAVAILABLE` | 400 / 503 | Turnstile |
| `EMAIL_TICKET_INVALID` | 400 | Vé thiếu, sai email, hết hạn hoặc đã dùng |
| `CONSENT_VERSION_MISMATCH` | 400 | Phiên bản đồng ý không khớp |
| `TAX_CODE_INVALID` | 400 | MST sai độ dài theo loại hình |
| `PLAN_INVALID` | 400 | Gói không tồn tại hoặc miễn phí |
| `SUBMIT_CONFLICT` | 409 | Nộp đồng thời, thử lại |
| `DOCUMENT_MISSING` / `DOCUMENT_EMPTY` | 400 | Thiếu file hoặc file rỗng |
| `DOCUMENT_TOO_LARGE` | 413 | > 5MB |
| `DOCUMENT_FORMAT` / `DOCUMENT_UNSAFE` / `DOCUMENT_DIMENSIONS` | 400 | Sai định dạng, PDF có mã chủ động, ảnh quá lớn |
| `DOCUMENT_NOT_REQUESTED` | 400 | Bổ sung loại file không được yêu cầu |
| `INVALID` (tracking) | 404 | Link theo dõi sai hoặc đã được thay bằng link mới hơn |
| `TRACKING_CLOSED` | 410 | Hồ sơ đã ở trạng thái cuối; body có `status` (`ACTIVATED`, `REJECTED`, `CANCELLED`, `EXPIRED`). Link không trả dữ liệu nào khác |
| `NOT_NEEDS_INFO` | 409 | Bổ sung khi hồ sơ không ở `NEEDS_INFO` |
| `INVALID` / `EXPIRED` / `ALREADY_ACTIVATED` / `CANCELLED` (activation) | 404 / 410 / 409 / 410 | Trạng thái link kích hoạt |
| `TRIAL_ALREADY_USED` | 409 | BR-68 |

FE cần dựng route `/registration/track?token=`; email gửi link này.

## B. Nhân viên nền tảng (`/platform-staff`, ADMIN kế thừa; có `/platform-admin` tương ứng cho request-info)

| Method | Đường dẫn | Ghi chú |
| --- | --- | --- |
| GET | `/platform-staff/registration-applications` | danh sách; thêm `NEEDS_INFO`, `CANCELLED`, `EXPIRED` ở bộ lọc trạng thái |
| GET | `/platform-staff/registration-applications/:id` | chi tiết; có `documents` (metadata), cảnh báo MST trùng, `emailDeliveryStatus` |
| GET | `/platform-staff/registration-applications/:id/documents` | danh sách metadata file |
| POST | `.../:id/documents/:documentId/view-link` | trả `{ url, expiresAt }` hết hạn ≤ 5 phút; ghi `DOCUMENT_VIEWED` |
| POST | `.../:id/request-info` | JSON `{ documentTypes: [...], note }` (note ≥ 3 ký tự) |
| POST | `.../:id/approve` | JSON thêm `checklist { mstActive, businessNameMatches, representativeMatchesId, idCardValid, noDuplicateConcern }`, cả năm phải `true` |
| POST | `.../:id/reject` | như cũ |
| GET | `/platform-staff/registration-applications/awaiting-activation` | thêm `emailDeliveryStatus` |

Mã lỗi: `CHECKLIST_INCOMPLETE` (400), `ALREADY_HANDLED` (409, kèm `handledBy`, `status`), `DOCUMENT_NOT_FOUND` (404), `DOCUMENT_DELETED` (410).
Nhật ký hỗ trợ: `supportActions[].actor` có thể `null`; dùng `actorType` (`USER`|`APPLICANT`|`SYSTEM`).
