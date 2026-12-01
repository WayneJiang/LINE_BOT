import { getMetadataArgsStorage } from "typeorm";
import { VenueRental } from "./venue-rental.entity";

describe("VenueRental entity metadata", () => {
  const storage = getMetadataArgsStorage();
  const column = (name: string) =>
    storage.columns.find(
      (c) => c.target === VenueRental && c.propertyName === name,
    );

  it("createdDate：CreateDateColumn 且 update: false（簽到截止由它推導，建立後不得修改）", () => {
    const col = column("createdDate");
    expect(col?.mode).toBe("createDate");
    expect(col?.options.update).toBe(false);
  });
});
