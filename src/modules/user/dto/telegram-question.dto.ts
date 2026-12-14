import { IsIn } from 'class-validator';

/**
 * POST /user/telegram-question: the member's answer to "do you also use
 * Telegram?". Either answer clears the question; 'yes' only means the app
 * sends them to the Mini App (their Telegram is added when they open it).
 */
export class TelegramQuestionDto {
  @IsIn(['yes', 'no'])
  answer: 'yes' | 'no';
}
