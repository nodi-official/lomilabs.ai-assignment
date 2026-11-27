import { Body, Controller, HttpCode, Inject, Param, Post } from '@nestjs/common';
import { reviewRequestSchema, type ReviewRequest } from '@lomi/contracts';
import { reviewValue, type Db } from '@lomi/db';
import { DB } from './config';
import { ZodPipe } from './zod.pipe';

/**
 * Reviews are append-only annotations: the extracted value is never overwritten.
 * The value's effective value is `latest correction ?? extracted value`.
 * Only the reviewable (latest extracted) version accepts reviews; older versions return 409.
 */
@Controller('values')
export class ValuesController {
  constructor(@Inject(DB) private readonly db: Db) {}

  @Post(':id/review')
  @HttpCode(201)
  async review(
    @Param('id') id: string,
    @Body(new ZodPipe(reviewRequestSchema)) body: ReviewRequest,
  ) {
    const r = await reviewValue(this.db, id, body);
    return {
      id: r.id,
      valueId: r.valueId,
      action: r.action,
      correctedValue: r.correctedValue,
      note: r.note,
      createdAt: r.createdAt,
    };
  }
}
