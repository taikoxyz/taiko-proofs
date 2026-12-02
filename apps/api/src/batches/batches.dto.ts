import { Transform } from "class-transformer";
import {
  IsBoolean,
  IsISO8601,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min
} from "class-validator";
import {
  BatchDateField,
  BatchProofType,
  BatchStatus,
  ProofSystem,
  TeeVerifier
} from "@taikoproofs/shared";

const batchStatusValues: BatchStatus[] = ["proposed", "proven", "verified"];
const proofSystemValues: ProofSystem[] = ["TEE", "SP1", "RISC0"];
const teeVerifierValues: TeeVerifier[] = ["SGX_GETH", "TDX_GETH", "SGX_RETH"];
const proofTypeValues: BatchProofType[] = ["all", "zk", "non-zk"];
const dateFieldValues: BatchDateField[] = ["proposedAt", "provenAt"];
// Bounds keep OFFSET scans and BigInt parsing cheap; real UI values are far below these.
const MAX_PAGE = 10_000;
const MAX_PAGE_SIZE = 100;
const MAX_SEARCH_LENGTH = 80;

const toBoolean = ({ value }: { value: unknown }) => {
  if (value === "true" || value === true) {
    return true;
  }
  if (value === "false" || value === false) {
    return false;
  }
  return value;
};

export class BatchesQueryDto {
  @IsOptional()
  @IsIn(batchStatusValues)
  status?: BatchStatus;

  @IsOptional()
  @Transform(({ value }) =>
    typeof value === "string" ? value.split(",").filter(Boolean) : value
  )
  @IsIn(proofSystemValues, { each: true })
  system?: ProofSystem[];

  @IsOptional()
  @Transform(({ value }) =>
    typeof value === "string" ? value.split(",").filter(Boolean) : value
  )
  @IsIn(teeVerifierValues, { each: true })
  teeVerifier?: TeeVerifier[];

  @IsOptional()
  @IsIn(proofTypeValues)
  proofType?: BatchProofType;

  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  hasProof?: boolean;

  @IsOptional()
  @IsIn(dateFieldValues)
  dateField?: BatchDateField;

  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  contested?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(MAX_SEARCH_LENGTH)
  search?: string;

  @IsOptional()
  @IsISO8601()
  start?: string;

  @IsOptional()
  @IsISO8601()
  end?: string;

  @IsOptional()
  @Transform(({ value }) => (value ? Number(value) : undefined))
  @IsInt()
  @Min(1)
  @Max(MAX_PAGE)
  page?: number;

  @IsOptional()
  @Transform(({ value }) => (value ? Number(value) : undefined))
  @IsInt()
  @Min(1)
  @Max(MAX_PAGE_SIZE)
  pageSize?: number;
}
