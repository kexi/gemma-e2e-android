import type { Check } from "@gemma-e2e/core/schema";
import Box from "@mui/material/Box";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import CancelIcon from "@mui/icons-material/Cancel";
import CheckCircleIcon from "@mui/icons-material/CheckCircle";
import { useI18n } from "./I18nProvider.tsx";

/** What each of a case's expectations came to on the screen it finished on. */
export function CheckList({ checks }: { checks: Check[] }) {
  const { t } = useI18n();

  return (
    <Box>
      <Typography variant="subtitle2" gutterBottom>
        {t.checks.heading}
      </Typography>
      <Stack component="ul" spacing={0.5} sx={{ listStyle: "none", m: 0, p: 0 }}>
        {checks.map(({ expectation, met }, index) => {
          const Icon = met ? CheckCircleIcon : CancelIcon;
          return (
            <Stack
              component="li"
              key={index}
              direction="row"
              spacing={1}
              sx={{ alignItems: "center" }}
            >
              <Icon
                fontSize="small"
                color={met ? "success" : "error"}
                titleAccess={met ? t.checks.met : t.checks.unmet}
              />
              <Typography variant="body2" sx={{ overflowWrap: "anywhere", minWidth: 0 }}>
                {t.checks.describe(expectation)}
              </Typography>
            </Stack>
          );
        })}
      </Stack>
    </Box>
  );
}
