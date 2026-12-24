import { Response } from 'express';
import * as admin from 'firebase-admin';
import { BaseController } from './base.controller';
import { ChatService } from '../services/chat.service';
import { AuthenticatedRequest } from '../types';

export class ChatController extends BaseController {
  private chatService: ChatService;

  constructor() {
    super();
    this.chatService = new ChatService();
  }

  async getMessages(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!req.user) {
        return this.sendUnauthorized(res, 'Authentication required');
      }

      const matchId = String(req.params.matchId);
      if (!matchId) return this.sendBadRequest(res, 'Match ID is required');

      const matchDoc = await admin.firestore().collection('matches').doc(matchId).get();
      if (!matchDoc.exists) return this.sendNotFound(res, 'Match not found');
      
      const rawLimit = req.query.limit ? Number.parseInt(String(req.query.limit), 10) : 50;
      const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 100) : 50;

      const messages = await this.chatService.getMessages(matchId, req.user.uid, limit);
      this.sendSuccess(res, 'Messages fetched successfully', { messages });
    } catch (error: any) {
      if (error.message.includes('Forbidden')) {
        this.sendForbidden(res, error.message);
      } else {
        this.handleError(error, res, 'Get messages');
      }
    }
  }

  async sendMessage(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!req.user) {
        return this.sendUnauthorized(res, 'Authentication required');
      }

      const matchId = String(req.params.matchId);
      if (!matchId) return this.sendBadRequest(res, 'Match ID is required');

      const matchDoc = await admin.firestore().collection('matches').doc(matchId).get();
      if (!matchDoc.exists) return this.sendNotFound(res, 'Match not found');
      
      const { content } = req.body;

      const message = await this.chatService.sendMessage(matchId, req.user.uid, content);
      this.sendCreated(res, 'Message sent successfully', { message });
    } catch (error: any) {
      if (error.message.includes('Forbidden')) {
        this.sendForbidden(res, error.message);
      } else {
        this.handleError(error, res, 'Send message');
      }
    }
  }
}
