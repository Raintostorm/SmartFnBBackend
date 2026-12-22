# TRIAL 14 ngày và thanh toán gói SmartFnB

## Luồng nghiệp vụ

- Admin duyệt hồ sơ: gửi link kích hoạt. Người nộp có thể chọn gói dùng thử ngay trên form đăng ký, hoặc chọn gói trả phí rồi dùng thử trước ở trang kích hoạt. Hồ sơ chọn dùng thử mà mã số thuế đã từng dùng thử (hoặc gói đang tắt) thì nhân viên phải duyệt bằng một gói trả phí. Khi kích hoạt dùng thử, doanh nghiệp nhận gói `TRIAL` giá 0 đồng, thời hạn đúng 14 × 24 giờ từ lúc kích hoạt. `TRIAL` là gói riêng: Admin sửa tên, hạn mức, tính năng và bật/tắt ở Gói dịch vụ; mã và giá 0 đồng cố định. Admin lưu được cấu hình mua thêm như gói khác, nhưng doanh nghiệp đang dùng thử chưa mua thêm được: mua thêm chỉ bán theo kỳ trả phí. Đổi gói chỉ áp cho lượt dùng thử mới. Tắt gói thì trang kích hoạt không cho chọn dùng thử. Các doanh nghiệp cũ không bị chuyển gói.
- Owner có thể chọn gói trả phí và mở PayOS khi TRIAL còn hạn hoặc đã hết hạn. Khi hết hạn, dữ liệu được giữ và quyền ghi bị chặn; quyền xem gói/thanh toán vẫn mở.
- Chỉ webhook PayOS của **tài khoản merchant SmartFnB** có chữ ký hợp lệ và đúng số tiền mới chuyển TRIAL sang gói trả phí. Thời hạn một tháng bắt đầu ở thời điểm xử lý webhook. Ngày TRIAL còn dư không cộng dồn. Webhook lặp không cộng thêm tháng.
- Email nhắc hạn được xếp ở các ngưỡng 7, 3 và 1 ngày; banner trong web hiện trong 7 ngày cuối. `EmailOutbox` dùng khóa chống gửi trùng giữa nhiều Render instance.

## Cấu hình Render

1. Triển khai BE với migration mới. Cấu hình hiện tại `render:start` chạy `pnpm prisma:migrate:deploy` trước khi mở server. **Không** chạy seed demo để bật tính năng này.
2. Migration `20261025050000_bootstrap_basic_and_trial_plans` tạo BASIC nếu chưa có: 300.000đ/tháng, 2 chi nhánh, 10 tài khoản, 30 bàn; đồng thời tạo TRIAL miễn phí sao chép hạn mức BASIC. Migration không ghi đè gói đã có. Sau migration, TRIAL không còn phụ thuộc BASIC.
3. Tạo **kênh PayOS riêng cho SmartFnB** để nhận phí nền tảng. Ghi `PLATFORM_PAYOS_CLIENT_ID`, `PLATFORM_PAYOS_API_KEY`, `PLATFORM_PAYOS_CHECKSUM_KEY` vào Render Environment của BE. Không đặt các khóa này trên Vercel/FE, không dùng `PAYOS_MASTER_KEY` hay khóa của nhà hàng để thay thế.
4. Đặt `PLATFORM_PAYOS_WEBHOOK_URL=https://<BE-host>/api/v1/webhooks/payos/platform` (đổi prefix nếu `API_PREFIX` khác). Đặt `PUBLIC_WEB_URL=https://<FE-host>` để PayOS trả Owner về `/owner/plan`.
5. Sau khi BE đã chạy công khai, đăng nhập Admin và gọi `POST /api/v1/admin/platform-billing/confirm-webhook` qua Swagger/API. BE dùng khóa SmartFnB gọi PayOS `confirm-webhook`; PayOS gửi mẫu có chữ ký đến URL ở bước 4. Chỉ khi phản hồi `confirmed: true` mới dùng thanh toán thật.
6. Để email nhắc hạn hoạt động, giữ `TRIAL_REMINDER_JOB_ENABLED=true` và cấu hình `EMAIL_API_KEY`, `EMAIL_FROM` (Resend đã xác thực domain). Nếu thiếu email config, giao diện vẫn nhắc hạn nhưng email sẽ nằm chờ trong outbox.

## Kiểm tra trước khi mở cho khách

- Tạo một hồ sơ thử, duyệt và kiểm tra gói là `TRIAL`, giá 0 đồng, hết hạn sau 14 ngày.
- Thanh toán bằng một giao dịch thử của **tài khoản merchant SmartFnB**. Kiểm tra PayOS gửi webhook, checkout thành `PAID`, Owner được gói đã mua và thời hạn mới bắt đầu lúc xác nhận.
- Gửi lại cùng webhook: thời hạn không thay đổi. Trở về từ PayOS mà không có webhook: gói vẫn là TRIAL.
- Thử khi TRIAL hết hạn: Owner vẫn vào được “Gói của tôi” để thanh toán, còn các thao tác ghi vẫn bị chặn.

Không chạy thanh toán thật chỉ để kiểm thử nếu chưa có quy trình đối soát/hoàn tiền. Nếu PayOS đã thu tiền nhưng webhook trả lỗi, cần kiểm tra giao dịch và xử lý thủ công trước khi thử lại.
