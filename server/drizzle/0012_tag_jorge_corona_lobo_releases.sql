-- Lobo 的书是按偏好角色暴狼入历的，内页画师 Jorge Corona（也是偏好画师）
-- 没挂上 artist_preference，日历画师筛选里找不到他。补挂双归属；
-- 只动还没挂画师的这三本（creators 均为 Skottie Young / Jorge Corona），
-- 条目不存在时是空操作。
UPDATE releases
SET artist_preference = 'Jorge Corona'
WHERE artist_preference IS NULL
  AND title IN ('Lobo #11', 'Lobo #12', 'Lobo Vol. 1: All Anti, No Hero');
