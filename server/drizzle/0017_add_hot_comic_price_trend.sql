ALTER TABLE hot_comics ADD COLUMN trend_direction TEXT;
--> statement-breakpoint
ALTER TABLE hot_comics ADD COLUMN trend_percent REAL;
--> statement-breakpoint
ALTER TABLE hot_comics ADD COLUMN trend_basis TEXT;
--> statement-breakpoint
UPDATE hot_comics SET trend_direction = 'up', trend_percent = 109, trend_basis = '近一周价格涨幅' WHERE lower(title) = lower('Marvel Super-Heroes Secret Wars #10 (1985)') AND trend_direction IS NULL;
--> statement-breakpoint
UPDATE hot_comics SET trend_direction = 'up', trend_percent = 100, trend_basis = '约一个月翻倍' WHERE lower(title) = lower('New Avengers #33 (2015)') AND trend_direction IS NULL;
--> statement-breakpoint
UPDATE hot_comics SET trend_direction = 'up', trend_percent = 275, trend_basis = '周成交量涨幅（量，非价格）' WHERE lower(title) = lower('Nova #1 (1976)') AND trend_direction IS NULL;
--> statement-breakpoint
UPDATE hot_comics SET trend_direction = 'up', trend_percent = 1482, trend_basis = '成交册数涨幅（量，非价格）' WHERE lower(title) = lower('300 #1 (1998) Frank Miller') AND trend_direction IS NULL;
