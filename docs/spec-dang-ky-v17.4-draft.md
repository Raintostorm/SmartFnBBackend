# Đặc tả bản nháp v17.4 — Xác minh hồ sơ đăng ký

Bản nháp bổ sung cho `Smart-FnB-Dac-ta-v17.3.md`. Chỉ nêu phần thay đổi: mục 5.1 (vòng đời), 6.1 và 6.10 (luồng đăng ký, duyệt), 7 (quy tắc từ BR-95), 25.2 và 30 (tiêu chí nghiệm thu). Khi có mâu thuẫn với v17.3, bản này thắng.

## 1. Vòng đời hồ sơ đăng ký (thay mục 5.1)

```
PENDING ──► NEEDS_INFO ──► PENDING          (nhân viên yêu cầu bổ sung; người nộp bổ sung xong)
PENDING ──► APPROVED ──► ACTIVATED          (duyệt; chủ chuỗi kích hoạt)
PENDING ──► REJECTED
PENDING | NEEDS_INFO | APPROVED ──► CANCELLED   (người nộp tự hủy; APPROVED chưa kích hoạt)
NEEDS_INFO quá 7 ngày ──► EXPIRED           (job hệ thống)
```

- Trạng thái cuối: ACTIVATED, REJECTED, CANCELLED, EXPIRED. Ở trạng thái cuối, link theo dõi và link kích hoạt đều vô hiệu.
- Mỗi email chỉ có một hồ sơ đang mở (PENDING, NEEDS_INFO, APPROVED).
- Duyệt, từ chối và yêu cầu bổ sung là cập nhật có điều kiện theo trạng thái hiện tại. Người đến sau nhận lỗi `ALREADY_HANDLED` kèm tên người đã xử lý.
- Hồ sơ cũ có `trialRequested` được chuyển sang gói BASIC, không mất dữ liệu.

## 2. Luồng nghiệp vụ

### 2.1 Nộp hồ sơ (thay 6.1)
1. Điền biểu mẫu: loại hình (`ENTERPRISE` | `HOUSEHOLD`), số chi nhánh dự kiến (1–100), MST, gói trả phí mong muốn, thông tin đại diện, đồng ý xử lý dữ liệu cá nhân nhạy cảm.
2. Đính kèm 3 file: `BUSINESS_CERT`, `ID_FRONT`, `ID_BACK` (JPG, PNG hoặc PDF, mỗi file ≤ 5MB).
3. Hệ thống trả cùng một phản hồi cho nộp mới và nộp trùng email. Gửi email có link theo dõi.

Không có lựa chọn dùng thử khi nộp. Dùng thử chỉ chọn ở trang kích hoạt.

### 2.2 Nhân viên xem xét (thay 6.10)
- Xem file minh chứng qua link ký có hạn ≤ 5 phút, chỉ vai trò nhân viên nền tảng và quản trị. Mỗi lần xem ghi nhật ký `DOCUMENT_VIEWED`.
- Yêu cầu bổ sung: chọn loại file cần nộp lại, ghi chú ≥ 3 ký tự.
- Duyệt: phải tích đủ checklist (`mstActive`, `businessNameMatches`, `representativeMatchesId`, `idCardValid`, `noDuplicateConcern`). Ảnh chụp checklist lưu trong nhật ký duyệt.
- MST trùng với hồ sơ khác chỉ hiện cảnh báo cho nhân viên, không chặn.
- Email duyệt nêu giá tháng và hai cách kích hoạt.

### 2.3 Kích hoạt
Trang kích hoạt luôn có hai đường: trả tháng đầu, hoặc dùng thử Basic 14 ngày. Nếu MST đã từng dùng thử, API trả `trialAvailable=false` để FE ẩn nút dùng thử.

## 3. Quy tắc nghiệp vụ mới

| Mã | Nội dung |
| --- | --- |
| BR-95 | MST bắt buộc, chuẩn hoá bằng cách bỏ khoảng trắng và dấu gạch. `ENTERPRISE` nhận 10 hoặc 13 số; `HOUSEHOLD` nhận 10, 12 hoặc 13 số. |
| BR-96 | Gói mong muốn khi nộp bắt buộc và phải là gói trả phí. Không có `trialRequested`. |
| BR-97 | Ba file minh chứng bắt buộc khi nộp. Định dạng kiểm bằng magic bytes, không theo đuôi file. Ảnh được mã hoá lại để bỏ EXIF. PDF chứa mã chủ động bị từ chối. |
| BR-98 | Bắt buộc đồng ý xử lý dữ liệu cá nhân nhạy cảm. Lưu `consentVersion`, `consentAt`, `consentIp`. |
| BR-99 | Đã bỏ: không dùng captcha. Chống lạm dụng dựa vào giới hạn theo IP và theo email (BR-100). |
| BR-100 | Giới hạn theo IP cho nộp hồ sơ (5 lần mỗi giờ), đếm trong DB. Vượt giới hạn trả 429. Không xác minh email nên giới hạn thêm theo email: tối đa 3 lần nộp mỗi giờ cho cùng một email (đếm theo băm SHA-256 của email, chỉ tính khi dữ liệu và file hợp lệ), vượt thì 429. Mục đích: không dùng form để làm ngập hộp thư người khác. Rủi ro còn lại: nộp trùng email đang có hồ sơ mở sẽ đổi link theo dõi, link cũ trong email của chủ email thật ngừng dùng được. |
| BR-101, BR-102 | Đã bỏ: không còn OTP và vé xác minh email. Bảng `registration_email_otps` và `registration_email_tickets` được giữ lại (không xoá bằng migration); dòng cũ được job bảo trì dọn sau 1 ngày. |
| BR-103 | Mỗi email chỉ có một hồ sơ đang mở. Nộp trùng nhận phản hồi như thành công và được gửi lại link theo dõi. Không bao giờ báo "email đã tồn tại". |
| BR-104 | Link theo dõi: token 256 bit, lưu băm, đổi mỗi lần gửi email chứa link, vô hiệu ở trạng thái cuối. Chỉ xem trạng thái, loại minh chứng đã nộp và ghi chú yêu cầu. Không trả file hay link file. |
| BR-105 | Bổ sung chỉ khi `NEEDS_INFO`, chỉ đúng các loại được yêu cầu. File mới tạo version mới, bản cũ đánh dấu đã thay thế. Sau đó về `PENDING`. |
| BR-106 | Người nộp được hủy khi `PENDING`, `NEEDS_INFO` hoặc `APPROVED` chưa kích hoạt. Hủy hồ sơ `APPROVED` vô hiệu link kích hoạt và hủy QR đang chờ. |
| BR-107 | `NEEDS_INFO` quá 7 ngày chuyển `EXPIRED`, có email báo. |
| BR-108 | File minh chứng nằm ở kho riêng, khoá ngẫu nhiên không chứa tên gốc, truy cập qua link ký ≤ 5 phút. Không dùng kho tài nguyên công khai. |
| BR-109 | File bị xoá 30 ngày sau khi hồ sơ vào trạng thái cuối. Giữ metadata và đặt `deletedAt`. |
| BR-110 | Mọi lần xem file minh chứng ghi `DOCUMENT_VIEWED` (ai, file nào, lúc nào). |
| BR-111 | Duyệt cần checklist đủ năm mục đều đúng, lưu ảnh chụp trong nhật ký duyệt. |
| BR-112 | Duyệt, từ chối, yêu cầu bổ sung là cập nhật có điều kiện theo trạng thái. Người thua nhận `ALREADY_HANDLED` kèm người xử lý. |
| BR-113 | `GET activation` trả mã lỗi riêng: `INVALID`, `EXPIRED` (kèm `maskedEmail`, `canResend`), `APPROVAL_EXPIRED`, `ALREADY_ACTIVATED`, `CANCELLED`. |
| BR-114 | Nhật ký kích hoạt (dùng thử và trả phí) cho phép không có `actorUserId`, có `actorType` (`USER`, `APPLICANT`, `SYSTEM`). |
| BR-115 | Email đăng ký (kích hoạt, tạo tài khoản chủ chuỗi, đã nhận hồ sơ, cần bổ sung, hủy, hết hạn) tự gửi lại tối đa 5 lần với khoảng cách tăng dần. Mọi dữ liệu người dùng trong email được escape HTML. |
| BR-116 | Màn nhân viên nhận `emailDeliveryStatus` của email kích hoạt hoặc email nhắc (cái nào mới hơn). |
| BR-118 | Hạn duyệt: hồ sơ `APPROVED` mà 30 ngày sau lúc duyệt (`approvalExpiresAt`) vẫn chưa kích hoạt thì chuyển `EXPIRED` với `expiredReason = APPROVAL_TIMEOUT` (`NEEDS_INFO` quá hạn ghi `NEEDS_INFO_TIMEOUT`). Mọi link được cấp có hạn `min(lúc cấp + 7 ngày, approvalExpiresAt)`. Trước khi hết hạn job kiểm QR tháng đầu với PayOS: đã trả thì kích hoạt, chưa trả thì huỷ QR; có khoản đang đối soát thì không hết hạn. Hết hạn đặt `closedAt` (bắt đầu 30 ngày giữ file), ghi `EXPIRE_APPROVAL` (SYSTEM) và gửi email kèm link nộp hồ sơ mới. Sau mốc này nhân viên gửi lại link hoặc đổi gói nhận 409 `APPROVAL_EXPIRED`. |
| BR-119 | Email nhắc: khi link hiện tại còn ≤ 2 ngày, job cấp token mới (giữ nguyên hạn) và gửi `REGISTRATION_ACTIVATION_REMINDER`, mỗi link một lần (`dedupeKey`). Không nhắc khi link được cấp với ít hơn 2 ngày, email đầu chưa gửi được, hoặc đang có QR tháng đầu chờ/đối soát. |
| BR-120 | Khách tự gửi lại link khi link hết hạn: `POST activation/resend { token }`, chỉ nhận token đang là link hiện tại của hồ sơ `APPROVED` còn trong hạn duyệt. Giới hạn 1 lần/10 phút và 3 lần/ngày theo hồ sơ, 10 lần/giờ theo IP (429 kèm `retryAfterSeconds`), tách khỏi ngân sách nộp hồ sơ. QR tháng đầu được kiểm với PayOS trước: đã trả thì kích hoạt và trả `ALREADY_ACTIVATED`; chưa xác nhận được thì 409 `PAYMENT_CHECK_PENDING`. Link mới chỉ gửi tới email trong hồ sơ; phản hồi chỉ có email che bớt và hạn mới. Nhật ký `RESEND_ACTIVATION` với `actorType = APPLICANT`. |

BR-68 giữ nguyên nhưng được kiểm trong transaction của `activateTrial`, dựa trên sổ MST đã dùng thử (13 số lấy 10 số đầu; 12 số giữ nguyên). Vi phạm trả `TRIAL_ALREADY_USED`.

Ngoài phạm vi: xác thực SĐT, eKYC, ảnh chân dung, giấy ATTP, giấy ủy quyền, tự động tra MST.

## 4. Use case bị ảnh hưởng

| Use case | Thay đổi |
| --- | --- |
| UC nộp hồ sơ đăng ký | Thêm 3 file, đồng ý, loại hình, số chi nhánh; bỏ dùng thử |
| UC duyệt hồ sơ | Xem file qua link ký, checklist, tranh chấp đồng thời |
| UC từ chối hồ sơ | Cập nhật có điều kiện |
| UC yêu cầu bổ sung (mới) | Chọn loại file, ghi chú, email có link theo dõi |
| UC theo dõi, bổ sung, hủy hồ sơ (mới) | Dùng link theo dõi, không cần đăng nhập |
| UC kích hoạt tài khoản | Hai đường, mã lỗi riêng, BR-68 trong transaction |
| UC gửi lại email | Worker tự gửi lại, hiển thị trạng thái gửi |

## 5. Tiêu chí nghiệm thu

1. Nộp hồ sơ không cần xác minh email; lần nộp thứ 4 trong một giờ cho cùng một email bị từ chối 429, email khác không bị ảnh hưởng.
2. Nộp hồ sơ không cần captcha; lần nộp thứ 6 trong một giờ từ cùng một IP bị từ chối 429.
3. File sai định dạng (kể cả đổi đuôi) hoặc lớn hơn 5MB bị từ chối; ảnh lưu không còn EXIF.
4. Nộp hồ sơ thứ hai cùng email khi đang mở nhận phản hồi giống thành công, không tạo hồ sơ mới, không lộ việc email tồn tại.
5. Người ẩn danh và Brand Manager không xem được file; nhân viên xem được, mỗi lần có một dòng `DOCUMENT_VIEWED`, link hết hạn sau 5 phút.
6. Hai nhân viên duyệt cùng lúc: một người thành công, người kia nhận `ALREADY_HANDLED` kèm tên.
7. Duyệt thiếu bất kỳ mục checklist nào bị từ chối; duyệt đủ thì nhật ký có ảnh chụp checklist.
8. Bổ sung khi hồ sơ không ở `NEEDS_INFO`, hoặc nộp loại file không được yêu cầu, bị từ chối.
9. Hủy hồ sơ `APPROVED` làm link kích hoạt trả `CANCELLED` và QR đang chờ bị hủy.
10. MST đã dùng thử: `GET activation` trả `trialAvailable=false`, `activateTrial` trả `TRIAL_ALREADY_USED`, kể cả khi hai yêu cầu đến cùng lúc.
11. Hồ sơ `NEEDS_INFO` quá 7 ngày thành `EXPIRED`; file bị xoá sau 30 ngày kể từ trạng thái cuối, metadata còn.
12. Email kích hoạt lỗi tự gửi lại tối đa 5 lần; màn nhân viên hiển thị trạng thái gửi.
13. Mọi dữ liệu người dùng trong email được escape HTML.
