-- A refund owes a tax document only for the part of it that undoes the sale: never for money
-- set aside (it came late and was no part of the order), nor for what was paid beyond the total
-- (a second payment given back). Taken from what is kept now and what earlier documents reversed,
-- so a refund turned back and made again reverses its tax once.
DROP TRIGGER `tax_document_refund_insert`;
--> statement-breakpoint
DROP TRIGGER `tax_document_refund_update`;
--> statement-breakpoint
CREATE TRIGGER `tax_document_refund_insert`
AFTER INSERT ON `order_payments`
WHEN NEW.`payment_type` = 'refund' AND NEW.`status` = 'refunded'
BEGIN
  INSERT INTO `tax_document_commands` (`id`, `operation`, `order_id`, `provider_id`, `calculation_id`, `refund_id`, `amount_minor`, `tax_minor`)
  SELECT 'tax-refund:' || NEW.`order_id` || ':' || NEW.`id`, 'refund', NEW.`order_id`, `snapshot`.`provider_id`, `snapshot`.`provider_calculation_id`, NEW.`id`,
    min(NEW.`amount_minor`, `sale`.`total` - min(`sale`.`total`, `sale`.`received` - `sale`.`returned`) - `sale`.`reversed`), 0
  FROM `order_tax_snapshots` AS `snapshot`
  CROSS JOIN (SELECT `total_amount_minor` AS `total`,
      (SELECT CAST(coalesce(sum(`paid`.`amount_minor`), 0) AS INTEGER) FROM `order_payments` AS `paid`
        WHERE `paid`.`order_id` = NEW.`order_id` AND `paid`.`payment_type` <> 'refund' AND `paid`.`status` = 'succeeded'
          AND coalesce(json_extract(`paid`.`metadata`, '$.latePayment.counts'), '') <> 'no') AS `received`,
      (SELECT CAST(coalesce(sum(`back`.`amount_minor`), 0) AS INTEGER) FROM `order_payments` AS `back`
        LEFT JOIN `order_payments` AS `source` ON `source`.`id` = json_extract(`back`.`metadata`, '$.sourcePaymentId')
        WHERE `back`.`order_id` = NEW.`order_id` AND `back`.`payment_type` = 'refund' AND `back`.`status` = 'refunded'
          AND coalesce(json_extract(`source`.`metadata`, '$.latePayment.counts'), '') <> 'no') AS `returned`,
      (SELECT CAST(coalesce(sum(`amount_minor`), 0) AS INTEGER) FROM `tax_document_commands`
        WHERE `order_id` = NEW.`order_id` AND `operation` = 'refund') AS `reversed`
    FROM `orders` WHERE `id` = NEW.`order_id`) AS `sale`
  WHERE `snapshot`.`order_id` = NEW.`order_id` AND `snapshot`.`provider_id` <> 'system' AND `snapshot`.`provider_calculation_id` IS NOT NULL
    AND `sale`.`total` - min(`sale`.`total`, `sale`.`received` - `sale`.`returned`) > `sale`.`reversed`
    AND NOT EXISTS (SELECT 1 FROM `order_payments` AS `late`
      WHERE `late`.`id` = json_extract(NEW.`metadata`, '$.sourcePaymentId') AND json_extract(`late`.`metadata`, '$.latePayment.counts') = 'no')
  ON CONFLICT (`id`) DO NOTHING;
END;
--> statement-breakpoint
CREATE TRIGGER `tax_document_refund_update`
AFTER UPDATE OF `status` ON `order_payments`
WHEN NEW.`payment_type` = 'refund' AND NEW.`status` = 'refunded' AND OLD.`status` IS NOT 'refunded'
BEGIN
  INSERT INTO `tax_document_commands` (`id`, `operation`, `order_id`, `provider_id`, `calculation_id`, `refund_id`, `amount_minor`, `tax_minor`)
  SELECT 'tax-refund:' || NEW.`order_id` || ':' || NEW.`id`, 'refund', NEW.`order_id`, `snapshot`.`provider_id`, `snapshot`.`provider_calculation_id`, NEW.`id`,
    min(NEW.`amount_minor`, `sale`.`total` - min(`sale`.`total`, `sale`.`received` - `sale`.`returned`) - `sale`.`reversed`), 0
  FROM `order_tax_snapshots` AS `snapshot`
  CROSS JOIN (SELECT `total_amount_minor` AS `total`,
      (SELECT CAST(coalesce(sum(`paid`.`amount_minor`), 0) AS INTEGER) FROM `order_payments` AS `paid`
        WHERE `paid`.`order_id` = NEW.`order_id` AND `paid`.`payment_type` <> 'refund' AND `paid`.`status` = 'succeeded'
          AND coalesce(json_extract(`paid`.`metadata`, '$.latePayment.counts'), '') <> 'no') AS `received`,
      (SELECT CAST(coalesce(sum(`back`.`amount_minor`), 0) AS INTEGER) FROM `order_payments` AS `back`
        LEFT JOIN `order_payments` AS `source` ON `source`.`id` = json_extract(`back`.`metadata`, '$.sourcePaymentId')
        WHERE `back`.`order_id` = NEW.`order_id` AND `back`.`payment_type` = 'refund' AND `back`.`status` = 'refunded'
          AND coalesce(json_extract(`source`.`metadata`, '$.latePayment.counts'), '') <> 'no') AS `returned`,
      (SELECT CAST(coalesce(sum(`amount_minor`), 0) AS INTEGER) FROM `tax_document_commands`
        WHERE `order_id` = NEW.`order_id` AND `operation` = 'refund') AS `reversed`
    FROM `orders` WHERE `id` = NEW.`order_id`) AS `sale`
  WHERE `snapshot`.`order_id` = NEW.`order_id` AND `snapshot`.`provider_id` <> 'system' AND `snapshot`.`provider_calculation_id` IS NOT NULL
    AND `sale`.`total` - min(`sale`.`total`, `sale`.`received` - `sale`.`returned`) > `sale`.`reversed`
    AND NOT EXISTS (SELECT 1 FROM `order_payments` AS `late`
      WHERE `late`.`id` = json_extract(NEW.`metadata`, '$.sourcePaymentId') AND json_extract(`late`.`metadata`, '$.latePayment.counts') = 'no')
  ON CONFLICT (`id`) DO NOTHING;
END;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (244, '0244_tax_reverses_the_sale', '7ca12d446dbbb94ed10a60c71a11bdc4f3b85487bed4a458b61c7ff7b16c6b05');
