// 固定 jest 的時區為 UTC（worker 會繼承這裡設定的環境變數）
module.exports = async () => {
  process.env.TZ = "UTC";
};
