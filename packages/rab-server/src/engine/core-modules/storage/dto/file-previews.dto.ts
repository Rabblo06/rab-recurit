import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsUUID,
} from 'class-validator';
export class FilePreviewsDto {
  @IsUUID('all', { each: true })
  @ArrayMinSize(1)
  @ArrayMaxSize(32)
  @ArrayUnique()
  fileIds!: string[];
}
