export default class Otp {
  otp: string;
  username: string;
  userId: number;
  createdAt: Date = new Date();
  expiresAt: Date = new Date(Date.now() + 5 * 60 * 1000); // 5 Minutes
  gameId?: number;
  versionId?: number;
  xDownloadSpeedLimit?: number;

  constructor(
    otp: string,
    username: string,
    userId: number,
    gameId?: number,
    versionId?: number,
    xDownloadSpeedLimit?: number,
  ) {
    this.otp = otp;
    this.username = username;
    this.userId = userId;
    this.gameId = gameId;
    this.versionId = versionId;
    this.xDownloadSpeedLimit = xDownloadSpeedLimit;
  }

  getLoggableData() {
    return {
      otp: "**REDACTED**",
      username: this.username,
      createdAt: this.createdAt,
      expiresAt: this.expiresAt,
      gameId: this.gameId,
      versionId: this.versionId,
      xDownloadSpeedLimit: this.xDownloadSpeedLimit,
    };
  }
}
