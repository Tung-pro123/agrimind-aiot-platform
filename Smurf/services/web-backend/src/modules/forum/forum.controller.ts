import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { Sessions, type SessionUser } from '../../session';
import { ForumService } from './forum.service';

@Controller('api/v1/forum')
export class ForumController {
  constructor(
    private readonly forumService: ForumService,
    private readonly sessions: Sessions,
  ) {}

  private requireUser(req: Request): SessionUser {
    const user = this.sessions.currentUser(req.headers.cookie);
    if (!user) throw new UnauthorizedException('Vui lòng đăng nhập.');
    return user;
  }

  @Get('posts')
  listPosts(
    @Req() req: Request,
    @Query('q') q?: string,
    @Query('category') category?: string,
    @Query('crop') crop?: string,
    @Query('status') status?: string,
    @Query('mine') mine?: string,
    @Query('saved') saved?: string,
    @Query('sort') sort?: string,
  ) {
    const user = this.requireUser(req);
    return this.forumService.listPosts(user, { q, category, crop, status, mine, saved, sort });
  }

  @Post('posts')
  createPost(@Req() req: Request, @Body() body: any) {
    const user = this.requireUser(req);
    return this.forumService.createPost(user, body);
  }

  @Get('posts/:id')
  getPost(@Req() req: Request, @Param('id') rawId: string) {
    const user = this.requireUser(req);
    const id = Number(rawId);
    if (!Number.isInteger(id) || id <= 0) throw new BadRequestException('Mã bài viết không hợp lệ.');
    return this.forumService.getPostDetail(id, user);
  }

  @Delete('posts/:id')
  deletePost(@Req() req: Request, @Param('id') rawId: string) {
    const user = this.requireUser(req);
    const id = Number(rawId);
    if (!Number.isInteger(id) || id <= 0) throw new BadRequestException('Mã bài viết không hợp lệ.');
    return this.forumService.deletePost(id, user);
  }

  @Post('posts/:id/comments')
  addComment(@Req() req: Request, @Param('id') rawId: string, @Body() body: any) {
    const user = this.requireUser(req);
    const id = Number(rawId);
    if (!Number.isInteger(id) || id <= 0) throw new BadRequestException('Mã bài viết không hợp lệ.');
    return this.forumService.addComment(id, user, body);
  }

  @Patch('posts/:id/accept/:commentId')
  acceptAnswer(
    @Req() req: Request,
    @Param('id') rawId: string,
    @Param('commentId') rawCommentId: string,
  ) {
    const user = this.requireUser(req);
    const postId = Number(rawId);
    const commentId = Number(rawCommentId);
    if (!Number.isInteger(postId) || postId <= 0 || !Number.isInteger(commentId) || commentId <= 0) {
      throw new BadRequestException('Tham số không hợp lệ.');
    }
    return this.forumService.acceptAnswer(postId, commentId, user);
  }

  @Post('likes/toggle')
  toggleLike(@Req() req: Request, @Body() body: any) {
    const user = this.requireUser(req);
    return this.forumService.toggleLike(user, body);
  }

  @Post('bookmarks/toggle')
  toggleBookmark(@Req() req: Request, @Body() body: { postId?: unknown }) {
    const user = this.requireUser(req);
    return this.forumService.toggleBookmark(user, Number(body?.postId));
  }

  @Post('uploads')
  uploadImage(@Req() req: Request) {
    this.requireUser(req);
    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    return this.forumService.saveUploadedImage(buf);
  }

  @Get('uploads/:filename')
  serveImage(@Req() req: Request, @Param('filename') filename: string, @Res() res: Response) {
    this.requireUser(req);
    const { buffer, mime } = this.forumService.readUploadedImage(filename);
    res.setHeader('Content-Type', mime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(buffer);
  }
}
