import { Transform } from 'class-transformer';
import { IsBoolean, IsOptional } from 'class-validator';
import { PaginationQuery } from '../../../core/http/pagination';

/**
 * The feed query.
 *
 * `unreadOnly` is the badge's own screen — "show me what I have not seen". It
 * filters the *list*; `unreadCount` in the response stays the member's true
 * unread total either way, because that is what the badge shows.
 */
export class NotificationsQuery extends PaginationQuery {
  @IsOptional()
  @Transform(({ value }) => (value === 'true' ? true : value === 'false' ? false : value))
  @IsBoolean()
  unreadOnly?: boolean;
}
