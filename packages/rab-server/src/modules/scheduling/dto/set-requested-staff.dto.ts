import { ArrayMaxSize, ArrayUnique, IsArray, IsUUID } from 'class-validator';

/** Optimistic concurrency snapshot; IDs are validated against server scope. */
export class SetRequestedStaffDto {
  @IsArray()
  @ArrayMaxSize(500)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  staffProfileIds!: string[];

  @IsArray()
  @ArrayMaxSize(500)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  expectedStaffProfileIds!: string[];
}
