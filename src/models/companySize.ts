import { z } from "zod";

export const companySizeSchema = z.enum([
  "0-20",
  "20-99",
  "100-499",
  "500-999",
  "1000-9999",
  "10000+",
]);

export type CompanySize = z.infer<typeof companySizeSchema>;
