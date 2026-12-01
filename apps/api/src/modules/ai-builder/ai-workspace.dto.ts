import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsObject, IsOptional, IsString, MaxLength, ValidateNested } from 'class-validator';
import { AiProposeDto } from './ai-builder.dto';
import { DOC_TEXT_LIMIT } from './document-text';

/** Texto de um documento lido antes (a tela manda de novo nas mensagens seguintes). */
export class AiWorkspaceDocumentDto {
  @IsString()
  @MaxLength(120)
  name: string;

  @IsString()
  @MaxLength(DOC_TEXT_LIMIT)
  text: string;
}

export class AiWorkspaceProposeDto extends AiProposeDto {
  @ApiPropertyOptional({ type: [AiWorkspaceDocumentDto], description: 'Documentos já lidos nesta conversa' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(3)
  @ValidateNested({ each: true })
  @Type(() => AiWorkspaceDocumentDto)
  documents?: AiWorkspaceDocumentDto[];
}

export class AiWorkspacePreviewDto {
  @ApiProperty({ description: 'Rascunho do construtor (o que mudou)' })
  @IsObject()
  @Type(() => Object)
  proposal: Record<string, unknown>;
}

export class AiWorkspaceApplyDto extends AiWorkspacePreviewDto {
  @ApiPropertyOptional({ description: 'A pessoa confirmou as exclusões do rascunho' })
  @IsOptional()
  @IsBoolean()
  confirmRemovals?: boolean;

  @ApiPropertyOptional({ description: 'O que a pessoa pediu na conversa (fica no histórico)' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @IsString({ each: true })
  @MaxLength(2000, { each: true })
  conversation?: string[];
}

export class AiWorkspacePdfPreviewDto extends AiWorkspacePreviewDto {
  @ApiProperty({ description: 'Chave do PDF no rascunho' })
  @IsString()
  @MaxLength(100)
  key: string;
}
