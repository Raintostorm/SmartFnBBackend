-- v17.4 đăng ký: thêm trạng thái hồ sơ. Tách riêng một migration vì giá trị enum mới chỉ dùng được sau khi commit.
ALTER TYPE "RegistrationApplicationStatus" ADD VALUE IF NOT EXISTS 'NEEDS_INFO';
ALTER TYPE "RegistrationApplicationStatus" ADD VALUE IF NOT EXISTS 'CANCELLED';
ALTER TYPE "RegistrationApplicationStatus" ADD VALUE IF NOT EXISTS 'EXPIRED';
