import type { ActionFunctionArgs } from "@remix-run/node";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { startPhotoCopies } from "../services/photo-copy-runner.server";

export const action = async ({ request }: ActionFunctionArgs) => {
    const { payload, session, topic, shop } = await authenticate.webhook(request);
    console.log(`Received ${topic} webhook for ${shop}`);

    const current = payload.current as string[];
    if (session) {
        await db.session.update({   
            where: {
                id: session.id
            },
            data: {
                scope: current.toString(),
            },
        });
    }

    // The merchant has just allowed Shopify Files: copy the photos waiting
    // for it now rather than at the next cron. Not awaited, so Shopify gets
    // its answer at once.
    if (Array.isArray(current) && current.includes("write_files")) startPhotoCopies(shop);
    return new Response();
};
