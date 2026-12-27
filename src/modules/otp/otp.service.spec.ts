import { UnauthorizedException } from "@nestjs/common";
import type { Mocked } from "vitest";
import { FilesService } from "../games/files.service.js";
import { Role } from "../users/models/role.enum.js";
import { UsersService } from "../users/users.service.js";
import { OtpService } from "./otp.service.js";

describe("OtpService", () => {
  let service: OtpService;
  let filesService: Mocked<FilesService>;
  let usersService: Mocked<UsersService>;
  const account = { username: "testuser", id: 1 };

  beforeEach(() => {
    filesService = {
      download: vi.fn(),
    } as any;

    usersService = {
      findOneByUserIdOrFail: vi
        .fn()
        .mockResolvedValue({ ...account, role: Role.USER }),
      assertUserCanAuthenticate: vi.fn(),
      getAgeFilterForUser: vi.fn().mockReturnValue(undefined),
    } as any;
    service = new OtpService(filesService, usersService);
  });

  describe("create", () => {
    it("should create an OTP and return the token string", () => {
      const result = service.create(account, 42, 7, 1024);
      expect(result).toBeDefined();
      expect(typeof result).toBe("string");
      expect(result.length).toBeGreaterThan(0);
    });

    it("should create unique OTPs for each call", () => {
      const otp1 = service.create(account, 1);
      const otp2 = service.create(account, 2);
      expect(otp1).not.toBe(otp2);
    });

    it("should create OTPs without optional parameters", () => {
      const result = service.create(account);
      expect(result).toBeDefined();
      expect(typeof result).toBe("string");
    });
  });

  describe("get", () => {
    it("should validate and consume a valid OTP", async () => {
      const mockResponse = { setHeader: vi.fn() } as any;
      const otp = service.create(account, 42, 7, 1024);
      filesService.download.mockResolvedValue({} as any);

      await service.get(otp, mockResponse);
      expect(filesService.download).toHaveBeenCalledWith(
        mockResponse,
        42,
        7,
        1024,
        undefined,
        undefined,
      );
    });

    it("applies current age restrictions when authorizing downloads", async () => {
      const response = { setHeader: vi.fn() } as any;
      const otp = service.create(account, 42, 7, 1024);
      usersService.getAgeFilterForUser.mockReturnValue(12);
      filesService.download.mockRejectedValue(new Error("Not found"));

      await expect(service.get(otp, response)).rejects.toThrow("Not found");
      expect(usersService.findOneByUserIdOrFail).toHaveBeenCalledWith(1, {
        loadDeletedEntities: false,
        loadRelations: false,
      });
      expect(filesService.download).toHaveBeenCalledWith(
        response,
        42,
        7,
        1024,
        undefined,
        12,
      );
      await expect(service.get(otp, response)).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it("rejects downloads after account access is revoked", async () => {
      const otp = service.create(account, 42);
      usersService.assertUserCanAuthenticate.mockImplementation(() => {
        throw new UnauthorizedException();
      });
      await expect(service.get(otp, {} as any)).rejects.toThrow(
        UnauthorizedException,
      );
      expect(filesService.download).not.toHaveBeenCalled();
    });

    it("rejects users whose role no longer permits downloads", async () => {
      const otp = service.create(account, 42);
      usersService.findOneByUserIdOrFail.mockResolvedValue({
        username: "testuser",
        role: Role.GUEST,
      } as any);
      await expect(service.get(otp, {} as any)).rejects.toThrow(
        UnauthorizedException,
      );
      expect(filesService.download).not.toHaveBeenCalled();
    });

    it("should throw UnauthorizedException for invalid OTP", async () => {
      const mockResponse = { setHeader: vi.fn() } as any;
      await expect(
        service.get("invalid-otp-value", mockResponse),
      ).rejects.toThrow(UnauthorizedException);
    });

    it("should throw UnauthorizedException for already consumed OTP", async () => {
      const mockResponse = { setHeader: vi.fn() } as any;
      const otp = service.create(account, 42);
      filesService.download.mockResolvedValue({} as any);

      // First use should succeed
      await service.get(otp, mockResponse);

      // Second use should fail
      await expect(service.get(otp, mockResponse)).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it("should throw UnauthorizedException for expired OTP", async () => {
      const mockResponse = { setHeader: vi.fn() } as any;
      const otp = service.create(account, 42);

      // Manually expire the OTP
      const otpMap = (service as any).otps;
      const otpEntry = otpMap.get(otp);
      otpEntry.expiresAt = new Date(Date.now() - 1000);

      await expect(service.get(otp, mockResponse)).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it("should pass download speed limit to filesService", async () => {
      const mockResponse = { setHeader: vi.fn() } as any;
      const otp = service.create(account, 99, undefined, 2048);
      filesService.download.mockResolvedValue({} as any);

      await service.get(otp, mockResponse);
      expect(filesService.download).toHaveBeenCalledWith(
        mockResponse,
        99,
        undefined,
        2048,
        undefined,
        undefined,
      );
    });

    it("should bind OTP download to the requested version id", async () => {
      const mockResponse = { setHeader: vi.fn() } as any;
      const otp = service.create(account, 101, 33, 4096);
      filesService.download.mockResolvedValue({} as any);

      await service.get(otp, mockResponse);

      expect(filesService.download).toHaveBeenCalledWith(
        mockResponse,
        101,
        33,
        4096,
        undefined,
        undefined,
      );
    });
  });
});
