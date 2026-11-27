import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseIntPipe,
  Post,
  Res,
  UploadedFile,
  UseInterceptors,
  Inject,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import {
  createDocumentSchema,
  type CreateDocumentRequest,
  type DocumentDetail,
  type DocumentSummary,
} from '@lomi/contracts';
import { addVersion, createDocument, retryDocument, type Db } from '@lomi/db';
import { DB } from './config';
import { DocumentsQuery } from './documents.query';
import { EnqueuerService } from './enqueuer.service';
import { ZodPipe } from './zod.pipe';

function requirePdf(file: Express.Multer.File | undefined): { name: string; bytes: Uint8Array } {
  if (!file) throw new BadRequestException('a PDF file is required (multipart field "file")');
  // Cheap sniff only — parsing happens in the worker so the upload stays instant.
  if (file.buffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
    throw new BadRequestException('file is not a PDF');
  }
  return { name: file.originalname, bytes: new Uint8Array(file.buffer) };
}

@Controller('documents')
export class DocumentsController {
  constructor(
    @Inject(DB) private readonly db: Db,
    // Explicit tokens: keeps DI working even if the compiler drops decorator metadata.
    @Inject(DocumentsQuery) private readonly query: DocumentsQuery,
    @Inject(EnqueuerService) private readonly enqueuer: EnqueuerService,
  ) {}

  @Get()
  list(): Promise<DocumentSummary[]> {
    return this.query.list();
  }

  /** 202: the version is durably queued in Postgres; extraction happens asynchronously. */
  @Post()
  @HttpCode(202)
  @UseInterceptors(FileInterceptor('file'))
  async create(
    @Body(new ZodPipe(createDocumentSchema)) body: CreateDocumentRequest,
    @UploadedFile() upload: Express.Multer.File | undefined,
  ): Promise<DocumentDetail> {
    const file = requirePdf(upload);
    const title = body.title ?? file.name.replace(/\.pdf$/i, '');
    const { documentId, version } = await createDocument(this.db, { type: body.type, title, file });
    await this.enqueuer.notify(version);
    return this.query.get(documentId);
  }

  /** New version. Any in-flight (queued/extracting) version of this document is superseded. */
  @Post(':id/versions')
  @HttpCode(202)
  @UseInterceptors(FileInterceptor('file'))
  async addVersion(
    @Param('id') id: string,
    @UploadedFile() upload: Express.Multer.File | undefined,
  ): Promise<DocumentDetail> {
    const file = requirePdf(upload);
    const result = await addVersion(this.db, id, file);
    if (result.created) await this.enqueuer.notify(result.version);
    return this.query.get(id);
  }

  @Get(':id')
  get(@Param('id') id: string): Promise<DocumentDetail> {
    return this.query.get(id);
  }

  @Get(':id/progress')
  progress(@Param('id') id: string) {
    return this.query.progress(id);
  }

  @Post(':id/retry')
  @HttpCode(202)
  async retry(@Param('id') id: string): Promise<DocumentDetail> {
    const version = await retryDocument(this.db, id);
    await this.enqueuer.notify(version);
    return this.query.get(id);
  }

  @Get(':id/versions/:n')
  version(@Param('id') id: string, @Param('n', ParseIntPipe) n: number) {
    return this.query.version(id, n);
  }

  /** Debugging: prompt + raw LLM response for every attempt. */
  @Get(':id/versions/:n/attempts')
  attempts(@Param('id') id: string, @Param('n', ParseIntPipe) n: number) {
    return this.query.attempts(id, n);
  }

  @Get(':id/versions/:n/file')
  async file(
    @Param('id') id: string,
    @Param('n', ParseIntPipe) n: number,
    @Res() res: Response,
  ): Promise<void> {
    const { name, bytes } = await this.query.file(id, n);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${name.replace(/"/g, '')}"`);
    res.send(Buffer.from(bytes));
  }
}
